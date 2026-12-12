import { describe, it, expect, vi } from 'vitest';
import { buildLocalToolset } from '../../src/agent/localTools.ts';
import { searchWeb } from '../../src/agent/webSearchTool.ts';

describe('web_search local tool', () => {
  it('registers only when a search function is wired, and routes the query', async () => {
    expect(buildLocalToolset({}).names.has('web_search')).toBe(false);
    const search = vi.fn(async (q: string) => `answer for ${q}`);
    const ts = buildLocalToolset({ webSearch: search });
    expect(await ts.execute('web_search', { query: ' EUR to RUB ' })).toBe('answer for EUR to RUB');
    await expect(ts.execute('web_search', { query: '' })).rejects.toThrow(/query/);
  });

  it('searchWeb runs one Responses call with the hosted web_search tool', async () => {
    const create = vi.fn(async () => ({ output_text: '1 EUR = 95 RUB' }));
    const llm = { responses: { create } } as unknown as Parameters<typeof searchWeb>[0];
    expect(await searchWeb(llm, 'gpt-5.4-mini', 'EUR to RUB')).toBe('1 EUR = 95 RUB');
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        model: 'gpt-5.4-mini',
        input: 'EUR to RUB',
        tools: [{ type: 'web_search' }],
      }),
      expect.objectContaining({ timeout: 20_000 }),
    );
  });
});
