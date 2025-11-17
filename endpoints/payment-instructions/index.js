const { createHandler } = require('@app-core/server');

/**
 * Payment instruction parser and executor handler
 * - Parses instruction string without using regex
 * - Validates business rules and returns required response shape
 */

function normalizeSpaces(s) {
  let t = s.trim();
  while (t.indexOf('  ') !== -1) {
    t = t.replace('  ', ' ');
  }
  return t;
}

function isPositiveIntegerString(s) {
  if (!s || s.length === 0) return false;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 48 || c > 57) return false; // not 0-9
  }
  // no leading + or - and not zero-length; treat "0" as invalid for positive requirement
  try {
    const n = parseInt(s, 10);
    return n > 0;
  } catch (e) {
    return false;
  }
}

function validateAccountIdFormat(id) {
  // allowed: letters, numbers, hyphens (-), periods (.), and at symbols (@)
  if (!id || id.length === 0) return false;
  for (let i = 0; i < id.length; i++) {
    const ch = id[i];
    const code = id.charCodeAt(i);
    const isDigit = code >= 48 && code <= 57;
    const isUpper = code >= 65 && code <= 90;
    const isLower = code >= 97 && code <= 122;
    const allowed = isDigit || isUpper || isLower || ch === '-' || ch === '.' || ch === '@';
    if (!allowed) return false;
  }
  return true;
}

function isSupportedCurrency(c) {
  if (!c) return false;
  const up = c.toUpperCase();
  return up === 'NGN' || up === 'USD' || up === 'GBP' || up === 'GHS';
}

function parseDateToken(dt) {
  // Expect YYYY-MM-DD with exact positions of '-'
  if (!dt || dt.length !== 10) return null;
  if (dt[4] !== '-' || dt[7] !== '-') return null;
  const y = dt.substring(0, 4);
  const m = dt.substring(5, 7);
  const d = dt.substring(8, 10);
  // all digits?
  for (let i = 0; i < y.length; i++) {
    if (y.charCodeAt(i) < 48 || y.charCodeAt(i) > 57) return null;
  }
  for (let i = 0; i < m.length; i++) {
    if (m.charCodeAt(i) < 48 || m.charCodeAt(i) > 57) return null;
  }
  for (let i = 0; i < d.length; i++) {
    if (d.charCodeAt(i) < 48 || d.charCodeAt(i) > 57) return null;
  }
  const yi = parseInt(y, 10);
  const mi = parseInt(m, 10);
  const di = parseInt(d, 10);
  // basic ranges
  if (mi < 1 || mi > 12) return null;
  if (di < 1 || di > 31) return null;
  // verify by constructing a UTC date and comparing components (to catch invalid dates like 2025-02-30)
  const ms = Date.UTC(yi, mi - 1, di);
  const dd = new Date(ms);
  if (dd.getUTCFullYear() !== yi || (dd.getUTCMonth() + 1) !== mi || dd.getUTCDate() !== di) return null;
  // return date string unchanged
  return dt;
}

function compareDateToTodayUTC(dateString) {
  // returns -1 if date < today, 0 if equal, 1 if date > today (compare only date portion in UTC)
  const parts = dateString.split('-');
  const yi = parseInt(parts[0], 10);
  const mi = parseInt(parts[1], 10);
  const di = parseInt(parts[2], 10);
  const their = Date.UTC(yi, mi - 1, di);
  const now = new Date();
  const todayUTC = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  if (their < todayUTC) return -1;
  if (their === todayUTC) return 0;
  return 1;
}

module.exports = createHandler({
  path: '/payment-instructions',
  method: 'post',
  middlewares: [],
  async handler(rc, helpers) {
    const payload = rc.body || {};
    const accountsInput = Array.isArray(payload.accounts) ? payload.accounts : [];
    const instructionRaw = (payload.instruction || '').toString();

    // default response skeleton
    const baseResponse = {
      type: null,
      amount: null,
      currency: null,
      debit_account: null,
      credit_account: null,
      execute_by: null,
      status: 'failed',
      status_reason: '',
      status_code: '',
      accounts: [],
    };

    // normalize spaces
    const instr = normalizeSpaces(instructionRaw);
    if (!instr || instr.length === 0) {
      baseResponse.status_reason = 'Malformed instruction: unable to parse keywords';
      baseResponse.status_code = 'SY03';
      return {
        status: helpers.http_statuses.HTTP_400_BAD_REQUEST,
        data: baseResponse,
      };
    }

    const tokens = instr.split(' ');
    if (tokens.length < 7) {
      baseResponse.status_reason = 'Malformed instruction: too short to parse';
      baseResponse.status_code = 'SY03';
      return {
        status: helpers.http_statuses.HTTP_400_BAD_REQUEST,
        data: baseResponse,
      };
    }

    const first = tokens[0].toUpperCase();
    if (first !== 'DEBIT' && first !== 'CREDIT') {
      baseResponse.status_reason = 'Missing required keyword (DEBIT or CREDIT)';
      baseResponse.status_code = 'SY01';
      return {
        status: helpers.http_statuses.HTTP_400_BAD_REQUEST,
        data: baseResponse,
      };
    }

    const response = Object.assign({}, baseResponse);
    response.type = first;

    // parse according to format
    try {
      let amountToken, currencyToken, debitAcc, creditAcc, onDate = null;
      if (first === 'DEBIT') {
        // Expected: DEBIT [amount] [currency] FROM ACCOUNT [debit] FOR CREDIT TO ACCOUNT [credit] [ON date]
        if (tokens.length < 11) {
          // minimal length check (without ON)
          // but allow more flexible checking below
        }
        amountToken = tokens[1];
        currencyToken = tokens[2];
        // check keywords sequence indexes - find 'FROM' at index >=3
        if (tokens[3].toUpperCase() !== 'FROM') {
          response.status_reason = 'Missing required keyword FROM in DEBIT instruction';
          response.status_code = 'SY01';
          return { status: helpers.http_statuses.HTTP_400_BAD_REQUEST, data: response };
        }
        if (tokens[4].toUpperCase() !== 'ACCOUNT') {
          response.status_reason = 'Missing required keyword ACCOUNT after FROM';
          response.status_code = 'SY01';
          return { status: helpers.http_statuses.HTTP_400_BAD_REQUEST, data: response };
        }
        debitAcc = tokens[5];
        if (!debitAcc) {
          response.status_reason = 'Malformed instruction: debit account missing';
          response.status_code = 'SY03';
          return { status: helpers.http_statuses.HTTP_400_BAD_REQUEST, data: response };
        }
        // expect FOR CREDIT TO ACCOUNT sequence starting at token 6..
        if (tokens.length < 10) {
          response.status_reason = 'Malformed instruction: missing FOR/CREDIT/TO/ACCOUNT parts';
          response.status_code = 'SY03';
          return { status: helpers.http_statuses.HTTP_400_BAD_REQUEST, data: response };
        }
        if (tokens[6].toUpperCase() !== 'FOR' || tokens[7].toUpperCase() !== 'CREDIT' || tokens[8].toUpperCase() !== 'TO' || tokens[9].toUpperCase() !== 'ACCOUNT') {
          response.status_reason = 'Invalid keyword order in DEBIT instruction';
          response.status_code = 'SY02';
          return { status: helpers.http_statuses.HTTP_400_BAD_REQUEST, data: response };
        }
        creditAcc = tokens[10];
        // optional ON clause at tokens[11] and tokens[12]
        if (tokens.length >= 13 && tokens[11].toUpperCase() === 'ON') {
          onDate = tokens[12];
        }
      } else { // CREDIT
        // Expected: CREDIT [amount] [currency] TO ACCOUNT [credit] FOR DEBIT FROM ACCOUNT [debit] [ON date]
        amountToken = tokens[1];
        currencyToken = tokens[2];
        if (tokens[3].toUpperCase() !== 'TO' || tokens[4].toUpperCase() !== 'ACCOUNT') {
          response.status_reason = 'Missing required TO ACCOUNT in CREDIT instruction';
          response.status_code = 'SY01';
          return { status: helpers.http_statuses.HTTP_400_BAD_REQUEST, data: response };
        }
        creditAcc = tokens[5];
        if (tokens.length < 11) {
          response.status_reason = 'Malformed instruction: missing FOR/DEBIT/FROM/ACCOUNT parts';
          response.status_code = 'SY03';
          return { status: helpers.http_statuses.HTTP_400_BAD_REQUEST, data: response };
        }
        if (tokens[6].toUpperCase() !== 'FOR' || tokens[7].toUpperCase() !== 'DEBIT' || tokens[8].toUpperCase() !== 'FROM' || tokens[9].toUpperCase() !== 'ACCOUNT') {
          response.status_reason = 'Invalid keyword order in CREDIT instruction';
          response.status_code = 'SY02';
          return { status: helpers.http_statuses.HTTP_400_BAD_REQUEST, data: response };
        }
        debitAcc = tokens[10];
        if (tokens.length >= 13 && tokens[11].toUpperCase() === 'ON') {
          onDate = tokens[12];
        }
      }

      // set parsed basics
      response.amount = isPositiveIntegerString(amountToken) ? parseInt(amountToken, 10) : null;
      response.currency = currencyToken ? currencyToken.toUpperCase() : null;
      response.debit_account = debitAcc || null;
      response.credit_account = creditAcc || null;
      response.execute_by = onDate || null;

      // perform basic syntax validations
      if (response.amount === null) {
        response.status_reason = 'Amount must be a positive integer';
        response.status_code = 'AM01';
        return { status: helpers.http_statuses.HTTP_400_BAD_REQUEST, data: response };
      }
      if (!isSupportedCurrency(response.currency)) {
        response.status_reason = 'Unsupported currency. Only NGN, USD, GBP, and GHS are supported';
        response.status_code = 'CU02';
        return { status: helpers.http_statuses.HTTP_400_BAD_REQUEST, data: response };
      }
      if (!validateAccountIdFormat(response.debit_account) || !validateAccountIdFormat(response.credit_account)) {
        response.status_reason = 'Invalid account ID format';
        response.status_code = 'AC04';
        return { status: helpers.http_statuses.HTTP_400_BAD_REQUEST, data: response };
      }
      if (response.debit_account === response.credit_account) {
        response.status_reason = 'Debit and credit accounts cannot be the same';
        response.status_code = 'AC02';
        return { status: helpers.http_statuses.HTTP_400_BAD_REQUEST, data: response };
      }

      // find accounts in provided accounts array. Maintain original request order for response accounts
      const accountsMap = {};
      for (let i = 0; i < accountsInput.length; i++) {
        const acc = accountsInput[i];
        accountsMap[acc.id] = acc;
      }
      if (!accountsMap[response.debit_account] || !accountsMap[response.credit_account]) {
        // if accounts not found, prepare accounts array according to rules: include only accounts that exist in request in original order
        const accountsResp = [];
        for (let i = 0; i < accountsInput.length; i++) {
          const acc = accountsInput[i];
          if (acc.id === response.debit_account || acc.id === response.credit_account) {
            accountsResp.push({
              id: acc.id,
              balance: acc.balance,
              balance_before: acc.balance,
              currency: (acc.currency || '').toUpperCase(),
            });
          }
        }
        response.accounts = accountsResp;
        response.status_reason = 'Account not found';
        response.status_code = 'AC03';
        return { status: helpers.http_statuses.HTTP_400_BAD_REQUEST, data: response };
      }

      // currency match between accounts
      const debitAccountObj = accountsMap[response.debit_account];
      const creditAccountObj = accountsMap[response.credit_account];
      const debitCurrency = (debitAccountObj.currency || '').toUpperCase();
      const creditCurrency = (creditAccountObj.currency || '').toUpperCase();
      if (debitCurrency !== creditCurrency) {
        response.status_reason = 'Account currency mismatch';
        response.status_code = 'CU01';
        // attach accounts unchanged in request order
        const accountsResp = [];
        for (let i = 0; i < accountsInput.length; i++) {
          const acc = accountsInput[i];
          if (acc.id === response.debit_account || acc.id === response.credit_account) {
            accountsResp.push({
              id: acc.id,
              balance: acc.balance,
              balance_before: acc.balance,
              currency: (acc.currency || '').toUpperCase(),
            });
          }
        }
        response.accounts = accountsResp;
        return { status: helpers.http_statuses.HTTP_400_BAD_REQUEST, data: response };
      }

      // validate date format if present
      if (response.execute_by) {
        const ok = parseDateToken(response.execute_by);
        if (!ok) {
          response.status_reason = 'Invalid date format';
          response.status_code = 'DT01';
          return { status: helpers.http_statuses.HTTP_400_BAD_REQUEST, data: response };
        }
      }

      // If date in future -> pending (do not change balances)
      if (response.execute_by && compareDateToTodayUTC(response.execute_by) === 1) {
        response.status = 'pending';
        response.status_reason = 'Transaction scheduled for future execution';
        response.status_code = 'AP02';
        // accounts unchanged
        const accountsResp = [];
        for (let i = 0; i < accountsInput.length; i++) {
          const acc = accountsInput[i];
          if (acc.id === response.debit_account || acc.id === response.credit_account) {
            accountsResp.push({
              id: acc.id,
              balance: acc.balance,
              balance_before: acc.balance,
              currency: (acc.currency || '').toUpperCase(),
            });
          }
        }
        response.accounts = accountsResp;
        return { status: helpers.http_statuses.HTTP_200_OK, data: response };
      }

      // Now check sufficient funds
      if (debitAccountObj.balance < response.amount) {
        response.status_reason = `Insufficient funds in debit account ${debitAccountObj.id}: has ${debitAccountObj.balance} ${debitCurrency}, needs ${response.amount} ${response.currency}`;
        response.status_code = 'AC01';
        // attach accounts unchanged
        const accountsResp = [];
        for (let i = 0; i < accountsInput.length; i++) {
          const acc = accountsInput[i];
          if (acc.id === response.debit_account || acc.id === response.credit_account) {
            accountsResp.push({
              id: acc.id,
              balance: acc.balance,
              balance_before: acc.balance,
              currency: (acc.currency || '').toUpperCase(),
            });
          }
        }
        response.accounts = accountsResp;
        return { status: helpers.http_statuses.HTTP_400_BAD_REQUEST, data: response };
      }

      // All validations passed; execute transaction immediately
      const finalAccounts = [];
      for (let i = 0; i < accountsInput.length; i++) {
        const acc = accountsInput[i];
        if (acc.id === response.debit_account) {
          finalAccounts.push({
            id: acc.id,
            balance_before: acc.balance,
            balance: acc.balance - response.amount,
            currency: (acc.currency || '').toUpperCase(),
          });
        } else if (acc.id === response.credit_account) {
          finalAccounts.push({
            id: acc.id,
            balance_before: acc.balance,
            balance: acc.balance + response.amount,
            currency: (acc.currency || '').toUpperCase(),
          });
        }
      }
      response.accounts = finalAccounts;
      response.status = 'successful';
      response.status_reason = 'Transaction executed successfully';
      response.status_code = 'AP00';
      return { status: helpers.http_statuses.HTTP_200_OK, data: response };
    } catch (e) {
      response.status_reason = 'Malformed instruction: unable to parse keywords';
      response.status_code = 'SY03';
      return { status: helpers.http_statuses.HTTP_400_BAD_REQUEST, data: response };
    }
  },
});
