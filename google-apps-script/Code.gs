const TAB_DEFINITIONS = {
  Reviews: ['review_id', 'account_id', 'location_id', 'reviewer_name', 'reviewer_profile_photo', 'star_rating', 'review_text', 'review_create_time', 'review_update_time', 'owner_reply', 'reply_status', 'ai_generated_reply', 'last_synced_at', 'last_replied_at', 'error_message'],
  'Reply History': ['history_id', 'review_id', 'previous_reply', 'new_reply', 'action_type', 'action_status', 'performed_by', 'timestamp', 'error_message'],
  Settings: ['setting_key', 'setting_value', 'updated_at'],
  'Sync Logs': ['sync_id', 'sync_started_at', 'sync_completed_at', 'reviews_found', 'reviews_updated', 'errors', 'sync_status']
};

function doPost(event) {
  try {
    const body = JSON.parse(event.postData.contents || '{}');
    const expected = PropertiesService.getScriptProperties().getProperty('CHAPTER_ONE_APPS_SCRIPT_SECRET');
    if (!expected || body.secret !== expected) return json_({ ok: false, error: 'Unauthorized.' });
    ensureSchema_();
    return json_({ ok: true, data: dispatch_(body.action, body) });
  } catch (error) {
    return json_({ ok: false, error: String(error && error.message ? error.message : error) });
  }
}

function doGet() { return json_({ ok: true, service: 'chapter-one-google-sheets-bridge' }); }

function dispatch_(action, body) {
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    if (action === 'readAll') return { reviews: readObjects_('Reviews'), settings: readObjects_('Settings') };
    if (action === 'upsertReviews') return upsertReviews_(body.rows || []);
    if (action === 'appendReplyHistory') return appendObject_('Reply History', body.row || {});
    if (action === 'upsertSettings') return upsertSettings_(body.rows || []);
    if (action === 'appendSyncLog') return appendObject_('Sync Logs', body.row || {});
    throw new Error('Unknown action: ' + action);
  } finally { lock.releaseLock(); }
}

function ensureSchema_() {
  const spreadsheet = SpreadsheetApp.getActiveSpreadsheet();
  Object.keys(TAB_DEFINITIONS).forEach(function(name) {
    let sheet = spreadsheet.getSheetByName(name);
    if (!sheet) sheet = spreadsheet.insertSheet(name);
    if (sheet.getLastRow() === 0) sheet.getRange(1, 1, 1, TAB_DEFINITIONS[name].length).setValues([TAB_DEFINITIONS[name]]);
  });
}

function readObjects_(name) {
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(name);
  if (!sheet || sheet.getLastRow() < 2) return [];
  const values = sheet.getRange(1, 1, sheet.getLastRow(), TAB_DEFINITIONS[name].length).getValues();
  const keys = TAB_DEFINITIONS[name];
  return values.slice(1).filter(function(row) { return row.some(function(value) { return value !== ''; }); }).map(function(row) {
    const item = {};
    keys.forEach(function(key, index) { item[key] = cell_(row[index]); });
    return item;
  });
}

function upsertReviews_(rows) {
  const name = 'Reviews';
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(name);
  const keys = TAB_DEFINITIONS[name];
  const existing = readObjects_(name);
  const rowById = {};
  existing.forEach(function(item, index) { if (item.review_id) rowById[item.review_id] = index + 2; });
  const append = [];
  rows.forEach(function(item) {
    const values = keys.map(function(key) { return item[key] == null ? '' : item[key]; });
    if (rowById[item.review_id]) sheet.getRange(rowById[item.review_id], 1, 1, keys.length).setValues([values]);
    else append.push(values);
  });
  if (append.length) sheet.getRange(sheet.getLastRow() + 1, 1, append.length, keys.length).setValues(append);
  return { updated: rows.length, appended: append.length };
}

function upsertSettings_(rows) {
  const name = 'Settings';
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(name);
  const existing = readObjects_(name);
  const rowByKey = {};
  existing.forEach(function(item, index) { if (item.setting_key) rowByKey[item.setting_key] = index + 2; });
  const append = [];
  rows.forEach(function(item) {
    const values = [item.setting_key || '', item.setting_value || '', item.updated_at || new Date().toISOString()];
    if (rowByKey[item.setting_key]) sheet.getRange(rowByKey[item.setting_key], 1, 1, 3).setValues([values]);
    else append.push(values);
  });
  if (append.length) sheet.getRange(sheet.getLastRow() + 1, 1, append.length, 3).setValues(append);
  return { updated: rows.length, appended: append.length };
}

function appendObject_(name, item) {
  const keys = TAB_DEFINITIONS[name];
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(name);
  sheet.appendRow(keys.map(function(key) { return item[key] == null ? '' : item[key]; }));
  return { appended: 1 };
}

function cell_(value) {
  if (Object.prototype.toString.call(value) === '[object Date]') return value.toISOString();
  return value == null ? '' : String(value);
}

function json_(value) { return ContentService.createTextOutput(JSON.stringify(value)).setMimeType(ContentService.MimeType.JSON); }
