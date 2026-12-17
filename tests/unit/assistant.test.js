import { describe, it, expect, vi } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import { askAssistant, answerFromInternalData } from '../../js/assistant/rules.js';

const data = {
  subjects: [{ id: 'math', name: 'Mathe' }, { id: 'klr', name: 'KLR' }],
  sessions: [
    { subjectId: 'math', startedAt: '2026-12-01T10:00:00Z', durationSeconds: 3600, note: 'Integrale', tags: ['Übung'] },
    { subjectId: 'klr', startedAt: '2026-12-02T10:00:00Z', tasks: [{ durationSeconds: 600 }] }
  ],
  todos: [{ title: 'Blatt 3', subjectId: 'math', done: false }, { title: 'x', done: true }],
  mocks: [{ subjectId: 'math' }]
};
const intent = q => answerFromInternalData(q, data).text.split('\n')[0];

describe('learning assistant (browser)', () => {
  it.each([
    ['Wie nutze ich das Session-Feature?', 'Intent: feature_help'],
    ['Zeig mir meine letzten 5 Sessions', 'Intent: recent_sessions'],
    ['Zeig meine schwachen Fächer', 'Intent: weak_areas'],
    ['Was soll ich heute lernen?', 'Intent: today_plan'],
    ['Was habe ich in Mathe gelernt?', 'Intent: learned_summary'],
    ['Mathe', 'Intent: learned_summary'],
    ['hallo', 'Intent: fallback']
  ])('%s -> %s', (q, expected) => expect(intent(q)).toBe(expected));

  it('summarises per subject including tags and task-based durations', () => {
    const t = askAssistant('Was habe ich in Mathe gelernt?', data).text;
    expect(t).toContain('Lernzeit gesamt: 1h 0m');
    expect(t).toContain('Übung (1)');
    expect(askAssistant('KLR', data).text).toContain('Lernzeit gesamt: 10m');
  });

  it('limits the number of listed sessions', () => {
    const t = askAssistant('letzte 1 sessions', data).text;
    expect(t).toContain('Letzte 1 Sessions');
  });

  it('handles empty input and missing data', () => {
    expect(askAssistant('   ', data)).toEqual({ ok: false, text: '' });
    expect(askAssistant('Was soll ich heute lernen?', undefined).ok).toBe(true);
  });

  it('does not perform any network request', () => {
    const spy = vi.spyOn(globalThis, 'fetch');
    askAssistant('Was habe ich gelernt?', data);
    expect(spy).not.toHaveBeenCalled();
  });

  it('the duplicated server implementations are gone', () => {
    expect(existsSync('api/ai/ask.js')).toBe(false);
    expect(readFileSync('vite.config.js', 'utf8')).not.toMatch(/ai\/ask|aiAskPlugin|icsProxyPlugin/);
    expect(readFileSync('js/views/materials.js', 'utf8')).not.toContain('/api/ai/ask');
  });
});
