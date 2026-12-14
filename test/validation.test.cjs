const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const apiSource = fs.readFileSync(
  path.resolve(__dirname, '../extension/mcp_server/api.js'),
  'utf8'
);

function getMarkedApiSnippet(startMarker, endMarker) {
  const start = apiSource.indexOf(startMarker);
  const end = apiSource.indexOf(endMarker, start + startMarker.length);
  assert.ok(start >= 0, `api.js marker missing: ${startMarker}`);
  assert.ok(end > start, `api.js marker missing: ${endMarker}`);
  return apiSource.slice(start, end);
}

const messageHeaderLimits = getMarkedApiSnippet('// BEGIN MESSAGE HEADER LIMITS', '// END MESSAGE HEADER LIMITS');

function loadProductionValidation() {
  const sandbox = {
    getConfiguredGetMessagesLimit: () => 10,
  };
  vm.createContext(sandbox);
  vm.runInContext([
    getMarkedApiSnippet('// BEGIN INLINE ATTACHMENT BASE64 HELPERS', '// END INLINE ATTACHMENT BASE64 HELPERS'),
    messageHeaderLimits,

    getMarkedApiSnippet("// BEGIN TOOL SCHEMA BUILDER", "// END TOOL SCHEMA BUILDER"),
    getMarkedApiSnippet('// BEGIN SEARCH RESULT LIMITS', '// END SEARCH RESULT LIMITS'),
    getMarkedApiSnippet('// BEGIN CONTACT FIELD CONSTANTS', '// END CONTACT FIELD CONSTANTS'),
    getMarkedApiSnippet('// BEGIN FILTER SEARCH TERM HELPERS', '// END FILTER SEARCH TERM HELPERS'),
    getMarkedApiSnippet('// BEGIN BOUNDED REFRESH HELPERS', '// END BOUNDED REFRESH HELPERS'),
    getMarkedApiSnippet('// BEGIN TOOL SCHEMA VALIDATOR', '// END TOOL SCHEMA VALIDATOR'),
    'this.isValidBase64 = isValidBase64;',
    'this.buildTools = buildTools;',
    'this.maxHeaderBatchIds = MAX_HEADER_BATCH_IDS;',
    getMarkedApiSnippet('// BEGIN TOOL CALL DISPATCH', '// END TOOL CALL DISPATCH'),
  ].join('\n'), sandbox);
  return sandbox;
}

const productionValidation = loadProductionValidation();
function validate(name, args) { return Array.from(productionValidation.validateToolArgs(name, args)); }
const validateProductionToolArgs = validate;
const richValidator = validate;
const HEADER_BATCH_TOOL = 'batchGetMessageHeaders';
const MAX_HEADER_BATCH_IDS = productionValidation.maxHeaderBatchIds;

describe('Validation: pagination parameters', () => {
  it('accepts offset as number', () => {
    const errors = validate('searchMessages', {
      query: 'test',
      offset: 50,
    });
    assert.equal(errors.length, 0);
  });

  it('rejects offset as string', () => {
    const errors = validate('searchMessages', {
      query: 'test',
      offset: 'fifty',
    });
    assert.equal(errors.length, 1);
    assert.match(errors[0], /must be number/);
  });

  it('accepts offset=0', () => {
    const errors = validate('searchMessages', {
      query: 'test',
      offset: 0,
    });
    assert.equal(errors.length, 0);
  });

  it('accepts offset with maxResults', () => {
    const errors = validate('searchMessages', {
      query: 'test',
      offset: 100,
      maxResults: 50,
    });
    assert.equal(errors.length, 0);
  });
});

const REFRESH_TEST_FOLDER_URI = 'imap://user@server/INBOX';
const REFRESH_TEST_FRACTIONAL_TIMEOUT_MS = 1500.5;
const REFRESH_TEST_STRING_TIMEOUT_MS = '15000';

describe('Validation: refreshFolder', () => {
  it('requires folderPath', () => {
    const errors = validateProductionToolArgs('refreshFolder', {});
    assert.equal(errors.length, 1);
    assert.match(errors[0], /Missing required parameter/);
    assert.match(errors[0], /folderPath/);
  });

  it('accepts a valid folderPath alone', () => {
    const errors = validateProductionToolArgs('refreshFolder', {
      folderPath: REFRESH_TEST_FOLDER_URI,
    });
    assert.equal(errors.length, 0);
  });

  it('accepts a valid folderPath with integer timeoutMs', () => {
    const errors = validateProductionToolArgs('refreshFolder', {
      folderPath: REFRESH_TEST_FOLDER_URI,
      timeoutMs: 20000,
    });
    assert.equal(errors.length, 0);
  });

  it('rejects number for folderPath', () => {
    const errors = validateProductionToolArgs('refreshFolder', {
      folderPath: 123,
    });
    assert.equal(errors.length, 1);
    assert.match(errors[0], /must be string/);
  });

  it('rejects non-integer timeoutMs', () => {
    const errors = validateProductionToolArgs('refreshFolder', {
      folderPath: REFRESH_TEST_FOLDER_URI,
      timeoutMs: REFRESH_TEST_FRACTIONAL_TIMEOUT_MS,
    });
    assert.equal(errors.length, 1);
    assert.match(errors[0], /must be an integer/);
  });

  it('rejects string timeoutMs', () => {
    const errors = validateProductionToolArgs('refreshFolder', {
      folderPath: REFRESH_TEST_FOLDER_URI,
      timeoutMs: REFRESH_TEST_STRING_TIMEOUT_MS,
    });
    assert.equal(errors.length, 1);
    assert.match(errors[0], /must be an integer/);
  });

  it('rejects unknown params', () => {
    const errors = validateProductionToolArgs('refreshFolder', {
      folderPath: REFRESH_TEST_FOLDER_URI,
      force: true,
    });
    assert.equal(errors.length, 1);
    assert.match(errors[0], /Unknown parameter/);
  });
});

describe('Validation: refreshCalendar production schema', () => {
  it('accepts omitted arguments for all enabled refreshable calendars', () => {
    assert.equal(validateProductionToolArgs('refreshCalendar', {}).length, 0);
  });

  it('accepts a calendar ID and an integer wait budget', () => {
    const errors = validateProductionToolArgs('refreshCalendar', {
      calendarId: 'calendar-a', timeoutMs: 5000,
    });
    assert.equal(errors.length, 0);
  });

  it('rejects a non-string calendar ID', () => {
    const errors = validateProductionToolArgs('refreshCalendar', { calendarId: 123 });
    assert.equal(errors.length, 1);
    assert.match(errors[0], /calendarId.*must be string/);
  });

  it('rejects a non-integer wait budget', () => {
    const errors = validateProductionToolArgs('refreshCalendar', { timeoutMs: REFRESH_TEST_FRACTIONAL_TIMEOUT_MS });
    assert.equal(errors.length, 1);
    assert.match(errors[0], /timeoutMs.*must be an integer/);
  });

  it('rejects a string wait budget', () => {
    const errors = validateProductionToolArgs('refreshCalendar', { timeoutMs: REFRESH_TEST_STRING_TIMEOUT_MS });
    assert.equal(errors.length, 1);
    assert.match(errors[0], /timeoutMs.*must be an integer/);
  });

  it('rejects unknown parameters', () => {
    const errors = validateProductionToolArgs('refreshCalendar', { force: true });
    assert.equal(errors.length, 1);
    assert.match(errors[0], /Unknown parameter.*force/);
  });

  it('advertises the same bounded wait and preserves each refresh tool access group', () => {
    const schemas = productionValidation.buildTools();
    for (const [name, group] of [['refreshFolder', 'messages'], ['refreshCalendar', 'calendar']]) {
      const tool = schemas.find(candidate => candidate.name === name);
      assert.equal(tool.group, group);
      assert.equal(tool.crud, 'read');
      const timeout = tool.inputSchema.properties.timeoutMs;
      assert.equal(timeout.type, 'integer');
      assert.equal(timeout.minimum, 1000);
      assert.equal(timeout.maximum, 25000);
    }
  });
});

describe('Validation: getMessages batch size', () => {
  const messageRef = { messageId: "message-1", folderPath: "imap://user@server/INBOX" };

  it('accepts messages at the configured cap', () => {
    const errors = validate('getMessages', {
      messages: Array.from({ length: 10 }, (_, index) => ({
        ...messageRef,
        messageId: `message-${index}`,
      })),
    });
    assert.deepStrictEqual(errors, []);
  });

  it('rejects empty messages arrays', () => {
    const errors = validate('getMessages', { messages: [] });
    assert.equal(errors.length, 1);
    assert.match(errors[0], /at least 1/);
  });

  it('rejects messages arrays over the configured cap', () => {
    const errors = validate('getMessages', {
      messages: Array.from({ length: 11 }, (_, index) => ({
        ...messageRef,
        messageId: `message-${index}`,
      })),
    });
    assert.equal(errors.length, 1);
    assert.match(errors[0], /at most 10/);
  });
});
describe('Validator: enum enforcement', () => {
  it('accepts an enum value that is in the list', () => {
    const errors = richValidator('getMessage', {
      messageId: 'm-1',
      folderPath: 'imap://x/INBOX',
      bodyFormat: 'markdown',
    });
    assert.equal(errors.length, 0);
  });

  it('rejects an enum value that is not in the list', () => {
    const errors = richValidator('getMessage', {
      messageId: 'm-1',
      folderPath: 'imap://x/INBOX',
      bodyFormat: 'docx',
    });
    assert.equal(errors.length, 1);
    assert.match(errors[0], /must be one of/);
    assert.match(errors[0], /bodyFormat/);
  });

  it('enum check still rejects when string type is satisfied but value is off-list', () => {
    const errors = richValidator('getMessage', {
      messageId: 'm-1',
      folderPath: 'imap://x/INBOX',
      bodyFormat: 'Markdown', // wrong case
    });
    assert.equal(errors.length, 1);
    assert.match(errors[0], /must be one of/);
  });
});

describe('Validator: getMessage inline images', () => {
  it('accepts includeInlineImages as a boolean', () => {
    const errors = richValidator('getMessage', {
      messageId: 'm-1',
      folderPath: 'imap://x/INBOX',
      includeInlineImages: true,
    });
    assert.equal(errors.length, 0);
  });

  it('rejects non-boolean includeInlineImages values', () => {
    const errors = richValidator('getMessage', {
      messageId: 'm-1',
      folderPath: 'imap://x/INBOX',
      includeInlineImages: 'yes',
    });
    assert.equal(errors.length, 1);
    assert.match(errors[0], /includeInlineImages/);
    assert.match(errors[0], /must be boolean/);
  });
});
describe('isValidBase64: canonical RFC 4648 semantics and large inputs', () => {
  const { isValidBase64 } = productionValidation;

  it('accepts canonical base64 with and without padding', () => {
    assert.equal(isValidBase64('AAAA'), true);
    assert.equal(isValidBase64('ABCD'), true);
    assert.equal(isValidBase64('AB=='), true);
    assert.equal(isValidBase64('ABC='), true);
    assert.equal(isValidBase64('ABCDAB=='), true);
    assert.equal(isValidBase64('+/+/'), true);
  });

  it('rejects non-canonical shapes', () => {
    assert.equal(isValidBase64(''), false);
    assert.equal(isValidBase64('A'), false);
    assert.equal(isValidBase64('AB'), false);
    assert.equal(isValidBase64('ABC'), false);
    assert.equal(isValidBase64('A==='), false);
    assert.equal(isValidBase64('===='), false);
    assert.equal(isValidBase64('AB=C'), false);
    assert.equal(isValidBase64('=ABC'), false);
    assert.equal(isValidBase64('ABCD=BCD'), false);
    assert.equal(isValidBase64('AAA!'), false);
    assert.equal(isValidBase64('AA A'), false);
    assert.equal(isValidBase64('AAAA\n'), false);
  });

  it('rejects non-string values', () => {
    assert.equal(isValidBase64(null), false);
    assert.equal(isValidBase64(undefined), false);
    assert.equal(isValidBase64(123), false);
    assert.equal(isValidBase64({}), false);
  });

  it('validates a multi-megabyte attachment payload', () => {
    const bytes = Buffer.alloc(5 * 1024 * 1024, 0x42);
    const encoded = bytes.toString('base64');
    assert.equal(isValidBase64(encoded), true);
    assert.equal(isValidBase64(encoded.slice(0, -1) + '!'), false);
  });
});

describe('recipient summary production schemas', () => {
  const runtime = loadProductionValidation();
  vm.runInContext(getMarkedApiSnippet('// BEGIN TOOL CALL DISPATCH', '// END TOOL CALL DISPATCH'), runtime);

  for (const name of ['searchMessages', 'getRecentMessages']) {
    it(`${name} accepts the optional boolean and null without changing the default`, () => {
      const tool = runtime.buildTools().find(item => item.name === name);
      assert.equal(tool.inputSchema.properties.fullRecipients.type, 'boolean');
      assert.ok(!tool.inputSchema.required.includes('fullRecipients'));
      for (const fullRecipients of [undefined, null, false, true]) {
        const args = { query: '', fullRecipients };
        if (name === 'getRecentMessages') delete args.query;
        assert.equal(runtime.validateToolArgs(name, args).length, 0);
        assert.equal(runtime.coerceToolArgs(name, args).fullRecipients, fullRecipients);
      }
    });

    it(`${name} applies the existing boolean coercion and rejects other types`, () => {
      for (const text of ['true', 'false']) {
        const args = runtime.coerceToolArgs(name, { fullRecipients: text });
        assert.equal(args.fullRecipients, text === 'true');
      }
      for (const fullRecipients of [1, {}, [], 'yes']) {
        const args = { query: '', fullRecipients };
        if (name === 'getRecentMessages') delete args.query;
        assert.ok(runtime.validateToolArgs(name, args).some(error => error.includes('fullRecipients')));
      }
    });
  }

  it('keeps full message and header reader schemas separate from row summaries', () => {
    for (const name of ['getMessage', 'getMessages', 'getMessageHeaders', 'batchGetMessageHeaders']) {
      const tool = runtime.buildTools().find(item => item.name === name);
      assert.equal(Object.hasOwn(tool.inputSchema.properties, 'fullRecipients'), false);
    }
  });
});

describe('Validation: getMessageHeaders', () => {
  it('accepts messageId + folderPath', () => {
    const errors = validate('getMessageHeaders', {
      messageId: '<abc@example.com>',
      folderPath: 'imap://user@server/INBOX',
    });
    assert.deepStrictEqual(errors, []);
  });

  it('rejects missing messageId', () => {
    const errors = validate('getMessageHeaders', {
      folderPath: 'imap://user@server/INBOX',
    });
    assert.equal(errors.length, 1);
    assert.match(errors[0], /Missing required parameter: messageId/);
  });

  it('rejects missing folderPath', () => {
    const errors = validate('getMessageHeaders', {
      messageId: '<abc@example.com>',
    });
    assert.equal(errors.length, 1);
    assert.match(errors[0], /Missing required parameter: folderPath/);
  });

  it('rejects messageId of the wrong type', () => {
    const errors = validate('getMessageHeaders', {
      messageId: 42,
      folderPath: 'imap://user@server/INBOX',
    });
    assert.equal(errors.length, 1);
    assert.match(errors[0], /must be string/);
  });

  it('rejects unknown parameters', () => {
    const errors = validate('getMessageHeaders', {
      messageId: '<abc@example.com>',
      folderPath: 'imap://user@server/INBOX',
      headers: ['Subject'],
    });
    assert.equal(errors.length, 1);
    assert.match(errors[0], /Unknown parameter: headers/);
  });
});

describe(`Validation: ${HEADER_BATCH_TOOL}`, () => {
  const folderPath = 'imap://user@server/INBOX';
  const boundsError = `Parameter 'messageIds' must contain at most ${MAX_HEADER_BATCH_IDS} item(s)`;

  it('accepts a valid batch', () => {
    const errors = validate(HEADER_BATCH_TOOL, {
      messageIds: Array.from({ length: 10 }, (_, index) => `<message-${index}@example.com>`),
      folderPath,
    });
    assert.deepStrictEqual(errors, []);
  });

  // No schema minItems: an empty array is valid at the dispatch layer; the
  // handler short-circuits it to { headers: {}, total: 0, failed: 0 }.
  it('accepts an empty messageIds array (handler returns the empty fast path)', () => {
    const errors = validate(HEADER_BATCH_TOOL, {
      messageIds: [],
      folderPath,
    });
    assert.deepStrictEqual(errors, []);
  });

  it(`accepts exactly ${MAX_HEADER_BATCH_IDS} ids and rejects ${MAX_HEADER_BATCH_IDS + 1} with a single bounds error`, () => {
    const ids = count => Array.from({ length: count }, (_, index) => `<message-${index}@example.com>`);
    assert.deepStrictEqual(validate(HEADER_BATCH_TOOL, {
      messageIds: ids(MAX_HEADER_BATCH_IDS),
      folderPath,
    }), []);
    const errors = validate(HEADER_BATCH_TOOL, {
      messageIds: ids(MAX_HEADER_BATCH_IDS + 1),
      folderPath,
    });
    assert.deepStrictEqual(errors, [boundsError]);
  });

  it('rejects an over-cap malformed batch with only the bounds error', () => {
    const errors = validate(HEADER_BATCH_TOOL, {
      messageIds: Array(MAX_HEADER_BATCH_IDS + 1).fill(null),
      folderPath,
    });
    assert.deepStrictEqual(errors, [boundsError]);
  });

  it('rejects messageIds passed as a non-array', () => {
    const errors = validate(HEADER_BATCH_TOOL, {
      messageIds: '<abc@example.com>',
      folderPath,
    });
    assert.equal(errors.length, 1);
    assert.match(errors[0], /must be an array/);
  });

  it('rejects missing folderPath', () => {
    const errors = validate(HEADER_BATCH_TOOL, {
      messageIds: ['<abc@example.com>'],
    });
    assert.equal(errors.length, 1);
    assert.match(errors[0], /Missing required parameter: folderPath/);
  });

  // The recursive validator walks the items, so a null element is rejected
  // before the handler runs.
  it('rejects a null array item', () => {
    const errors = validate(HEADER_BATCH_TOOL, {
      messageIds: ['<abc@example.com>', null],
      folderPath,
    });
    assert.equal(errors.length, 1);
    assert.match(errors[0], /messageIds\[1\]/);
  });

  it('rejects an empty-string id', () => {
    const errors = validate(HEADER_BATCH_TOOL, {
      messageIds: [''],
      folderPath,
    });
    assert.equal(errors.length, 1);
    assert.match(errors[0], /at least 1 character/);
  });
});

describe('Validation: searchAttachments', () => {
  for (const [name, maximum] of [['maxResults', 200], ['scanCap', 50000]]) {
    it(`accepts both bounds for ${name}`, () => {
      for (const value of [1, maximum]) {
        assert.deepStrictEqual(validateProductionToolArgs('searchAttachments', { nameContains: 'x', [name]: value }), []);
      }
    });
  }

  for (const name of ['nameContains', 'contentType', 'folderPath']) {
    it(`rejects an empty ${name}`, () => {
      const errors = validateProductionToolArgs('searchAttachments', { nameContains: 'x', [name]: '' });
      assert.equal(errors.length, 1);
      assert.match(errors[0], /at least 1/);
    });
  }

  it('accepts only nameContains (no required params)', () => {
    const errors = validateProductionToolArgs('searchAttachments', { nameContains: 'invoice' });
    assert.deepStrictEqual(errors, []);
  });

  it('accepts only contentType', () => {
    const errors = validateProductionToolArgs('searchAttachments', { contentType: 'application/pdf' });
    assert.deepStrictEqual(errors, []);
  });

  it('accepts both filters plus folderPath, maxResults, scanCap', () => {
    const errors = validateProductionToolArgs('searchAttachments', {
      nameContains: 'invoice',
      contentType: 'application/pdf',
      folderPath: 'imap://user@server/INBOX',
      maxResults: 100,
      scanCap: 10000,
    });
    assert.deepStrictEqual(errors, []);
  });

  // required: [] -- no params are mandatory at the validation layer. The
  // "provide at least one filter" rule is enforced by the handler, not the
  // schema, so an empty args object passes validation.
  it('accepts an empty args object (the filter rule lives in the handler)', () => {
    const errors = validateProductionToolArgs('searchAttachments', {});
    assert.deepStrictEqual(errors, []);
  });

  it('rejects nameContains of the wrong type', () => {
    const errors = validateProductionToolArgs('searchAttachments', { nameContains: 42 });
    assert.equal(errors.length, 1);
    assert.match(errors[0], /must be string/);
  });

  it('rejects contentType of the wrong type', () => {
    const errors = validateProductionToolArgs('searchAttachments', { contentType: true });
    assert.equal(errors.length, 1);
    assert.match(errors[0], /must be string/);
  });

  it('accepts integer maxResults', () => {
    const errors = validateProductionToolArgs('searchAttachments', { nameContains: 'x', maxResults: 50 });
    assert.deepStrictEqual(errors, []);
  });

  it('rejects non-integer (float) maxResults', () => {
    const errors = validateProductionToolArgs('searchAttachments', { nameContains: 'x', maxResults: 12.5 });
    assert.equal(errors.length, 1);
    assert.match(errors[0], /must be an integer/);
  });

  it('rejects string maxResults', () => {
    const errors = validateProductionToolArgs('searchAttachments', { nameContains: 'x', maxResults: '50' });
    assert.equal(errors.length, 1);
    assert.match(errors[0], /must be an integer/);
  });

  it('rejects non-integer (float) scanCap', () => {
    const errors = validateProductionToolArgs('searchAttachments', { contentType: 'image/', scanCap: 99.9 });
    assert.equal(errors.length, 1);
    assert.match(errors[0], /must be an integer/);
  });

  it('rejects unknown parameters', () => {
    const errors = validateProductionToolArgs('searchAttachments', {
      nameContains: 'invoice',
      regex: true,
    });
    assert.equal(errors.length, 1);
    assert.match(errors[0], /Unknown parameter: regex/);
  });
});
