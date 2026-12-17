const test = require('node:test');
const assert = require('node:assert/strict');

test('host language controls flashcard labels without changing identifiers', async () => {
  const { t } = await import('../src/locale.js');
  assert.equal(t('Flashcards'), 'Flashcards');
  globalThis.document = { documentElement: { lang: 'zh-CN' } };
  try {
    assert.equal(t('Flashcards'), '闪卡');
    assert.equal(t('Create deck'), '创建卡组');
    assert.equal(t('Scheduled reviews'), '复习记录');
    assert.equal(t('review'), 'review');
    document.documentElement.lang = 'en';
    assert.equal(t('Scheduled reviews'), 'Scheduled reviews');
  } finally { delete globalThis.document; }
});
