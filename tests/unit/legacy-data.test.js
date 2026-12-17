import { describe, it, expect, beforeEach } from 'vitest';
import { findLegacyStates, buildLegacyExport } from '../../js/legacyData.js';

const CURRENT = '11111111-1111-4111-8111-111111111111';
const LEGACY = 'ddb71b69-1c5e-4a6b-9d3e-000000000001';

beforeEach(() => localStorage.clear());

describe('legacy local data', () => {
  it('lists legacy states but not the signed-in account', () => {
    localStorage.setItem(`learn.v1:${CURRENT}`, JSON.stringify({ settings: { name: 'Neu' }, sessions: [] }));
    localStorage.setItem(`learn.v1:${LEGACY}`, JSON.stringify({ settings: { name: 'Ali' }, sessions: [{}, {}], todos: [{}], subjects: [] }));
    localStorage.setItem('learn.v1.backup_index:x', '[]');
    localStorage.setItem('learn.sync_queue', JSON.stringify([{ userId: LEGACY, type: 'upsert-session' }, { userId: CURRENT }]));
    const list = findLegacyStates(CURRENT);
    expect(list).toEqual([{ id: LEGACY, storageKey: `learn.v1:${LEGACY}`, name: 'Ali', sessions: 2, todos: 1, subjects: 0, pendingSync: 1 }]);
  });

  it('ignores keys that are not UUID-scoped states', () => {
    localStorage.setItem('learn.v1:not-a-uuid', '{"sessions":[]}');
    localStorage.setItem('learn.v1:<img src=x>', '{"sessions":[]}');
    expect(findLegacyStates(CURRENT)).toEqual([]);
  });

  it('export is a re-importable backup and includes unsynced queue entries; nothing is deleted', () => {
    const state = { version: 2, settings: { name: 'Ali' }, sessions: [{ id: 's' }], subjects: [{ id: 'math' }] };
    localStorage.setItem(`learn.v1:${LEGACY}`, JSON.stringify(state));
    localStorage.setItem('learn.sync_queue', JSON.stringify([{ userId: LEGACY, type: 'upsert-session', data: { id: 's' } }]));
    const doc = buildLegacyExport(`learn.v1:${LEGACY}`);
    expect(doc.sessions).toEqual(state.sessions);
    expect(doc.settings).toEqual(state.settings);
    expect(doc._exportMeta).toMatchObject({ kind: 'legacy-local-profile', legacyProfileId: LEGACY });
    expect(doc._exportMeta.pendingSyncQueue).toHaveLength(1);
    expect(localStorage.getItem(`learn.v1:${LEGACY}`)).not.toBeNull();
    expect(localStorage.getItem('learn.sync_queue')).not.toBeNull();
  });
});
