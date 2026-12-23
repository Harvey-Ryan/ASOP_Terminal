import test from 'node:test';
import assert from 'node:assert/strict';
import { checkConnectorBriefing, connectorImageUrl, connectorOn, connectorServerAllowed } from '../dist/index.js';

test('off unless on; Fleet 919 unless servers are named', () => {
  assert.equal(connectorOn({}), false);
  assert.equal(connectorOn({ CLAUDE_CONNECTOR_ENABLED: 'on' }), true);
  assert.equal(connectorServerAllowed({}, '1497395378495160493'), true);
  assert.equal(connectorServerAllowed({}, '1'), false);
  assert.equal(connectorServerAllowed({ CLAUDE_CONNECTOR_SERVER_IDS: '1, 2' }, '2'), true);
  assert.equal(connectorServerAllowed({ CLAUDE_CONNECTOR_SERVER_IDS: '1, 2' }, '1497395378495160493'), false);
});

test('picture links: exact hosts over https only', () => {
  assert.ok(connectorImageUrl('https://media.starcitizen.tools/e/eb/Vanduul_Mauler_incursion.webp'));
  for (const bad of ['https://imgur.com/a', 'http://i.imgur.com/a.png', 'https://u:p@i.imgur.com/a.png', '', null])
    assert.equal(connectorImageUrl(bad), null);
});

test('a good briefing has no problems; pictures must be ones the site shows', () => {
  const pic = (imageUrl) =>
    checkConnectorBriefing({ sections: [{ kind: 'image', title: 'Map', imageUrl }] }, '55').problems.length;
  assert.equal(pic('/uploads/55/a.webp'), 0);
  assert.equal(pic('https://media.robertsspaceindustries.com/x/y.jpg'), 0);
  assert.equal(pic('/uploads/56/a.webp'), 1);
  assert.equal(pic('/uploads/55/../56/a.webp'), 1);
  assert.equal(pic('https://i.imgur.com/a.png'), 1);
  assert.equal(pic('javascript:alert(1)'), 1);
});

test('names what would be cut or dropped', () => {
  const { problems } = checkConnectorBriefing(
    {
      facts: [1, 2, 3, 4, 5].map(() => ({ label: 'x'.repeat(25), value: 'y' })),
      sections: [
        { kind: 'slides', title: 't' },
        { kind: 'text', title: 't', imageUrl: '/uploads/55/a.webp' },
      ],
    },
    '55',
  );
  assert.ok(problems.includes('facts has 5 entries; the most is 4'));
  assert.ok(problems.includes('fact 1 label is 25 characters; the most is 24'));
  assert.ok(problems.some((p) => p.startsWith('section 1 kind')));
  assert.ok(problems.some((p) => p.startsWith('section 2 has imageUrl')));
  assert.deepEqual(checkConnectorBriefing('x', '55').problems, ['briefing must be an object']);
});
