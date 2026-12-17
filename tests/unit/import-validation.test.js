// @vitest-environment jsdom
import { describe, it, expect } from 'vitest';
import { sanitizeImportedState } from '../../js/lib/importValidation.js';

const base = () => ({ version: 2, settings: { theme: 'dark' }, sessions: [], subjects: [] });

describe('sanitizeImportedState', () => {
  it('rejects non-backups', () => {
    expect(() => sanitizeImportedState(null)).toThrow();
    expect(() => sanitizeImportedState([])).toThrow();
    expect(() => sanitizeImportedState({ sessions: [] })).toThrow(/keine gültigen Lerndaten/);
  });

  it('keeps valid data unchanged (incl. nested settings)', () => {
    const input = { ...base(), settings: { theme: 'dark', goals: { math: 5 }, __appData: { x: [1, 2] } },
      subjects: [{ id: 'math', name: 'Mathe', colorHex: '#AABBCC', examDate: '2027-01-01' }],
      sessions: [{ id: '0d5c4a5e-8a3c-4b84-9d2f-1a2b3c4d5e6f', subjectId: 'math', rating: 4, note: 'ok' }] };
    const { state, dropped } = sanitizeImportedState(structuredClone(input));
    expect(state).toEqual(input);
    expect(dropped).toEqual({});
  });

  it('drops entries with malicious or missing ids and dedupes', () => {
    const { state, dropped } = sanitizeImportedState({ ...base(),
      sessions: [{ id: 'a' }, { id: 'a' }, { id: 'x"><img src=x onerror=1>' }, { note: 'no id' }, 'str', null,
        { id: 'b', subjectId: '"><svg>' }] });
    expect(state.sessions.map(s => s.id)).toEqual(['a']);
    expect(dropped.sessions).toBe(6);
  });

  it('neutralises colours, PDF URLs and ratings', () => {
    const { state } = sanitizeImportedState({ ...base(),
      subjects: [{ id: 'm', name: 'M', colorHex: 'red;background:url(javascript:1)', color: 'expression(1)',
        pdfs: [{ name: 'a', dataUrl: 'javascript:alert(1)' }, { name: 'b', dataUrl: 'data:application/pdf;base64,JVBERi0=' }, { name: 'c', path: '../../x' }] }],
      mocks: [{ id: 'k', pdfAttachment: { name: 'x', dataUrl: 'data:text/html,<script>' }, score: 1, maxScore: 2 }],
      sessions: [{ id: 's', rating: 99 }] });
    const s = state.subjects[0];
    expect(s.colorHex).toBeNull();
    expect(s.color).toBe('var(--subject-m)');
    expect(s.pdfs.map(p => p.name)).toEqual(['b']);
    expect(state.mocks[0].pdfAttachment).toBeNull();
    expect(state.sessions[0].rating).toBe(5);
  });

  it('strips prototype-pollution keys', () => {
    const input = JSON.parse('{"version":2,"settings":{"__proto__":{"polluted":1},"a":1},"sessions":[],"subjects":[]}');
    const { state } = sanitizeImportedState(input);
    expect(({}).polluted).toBeUndefined();
    expect(Object.prototype.hasOwnProperty.call(state.settings, '__proto__')).toBe(false);
    expect(state.settings.a).toBe(1);
  });

  it('drops mocks with invalid scores and non-array collections', () => {
    const { state, dropped } = sanitizeImportedState({ ...base(), mocks: [{ id: 'z', score: 1, maxScore: 0 }], todos: 'nope' });
    expect(state.mocks).toEqual([]);
    expect(state.todos).toBeUndefined();
    expect(dropped).toEqual({ mocks: 1, todos: 1 });
  });
});
