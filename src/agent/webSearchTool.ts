import type OpenAI from 'openai';
import type { OpenAiFunctionTool } from './toolBridge.ts';

/** Function-tool stand-in for OpenAI's hosted `web_search`, for the Realtime
 *  voice path: Realtime sessions can't use hosted tools, so the speaker calls
 *  this and a one-shot Responses request does the actual search. The
 *  Responses agent keeps the hosted tool and never gets this one. */
export const WEB_SEARCH_TOOL_NAME = 'web_search';

export function buildWebSearchTool(): OpenAiFunctionTool {
  return {
    type: 'function',
    name: WEB_SEARCH_TOOL_NAME,
    description:
      'Search the internet for current facts: exchange rates, prices, news, opening hours, ' +
      'sports results, anything that changes or that you are not sure of. Never guess such ' +
      'numbers from memory — call this. Takes a few seconds. Not for anything inside the ' +
      'home (that is Home Assistant) and not for the weather (that is get_weather).',
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description:
            'What to find, as a self-contained question, e.g. "EUR to RUB exchange rate today".',
        },
      },
      required: ['query'],
      additionalProperties: false,
    },
  };
}

// Under pipecat-voice's 25 s "thinking" cap, so a slow search fails as a tool
// error the model can talk about instead of a silent give-up.
const SEARCH_TIMEOUT_MS = 20_000;

/** One-shot Responses request with the hosted `web_search` tool. */
export async function searchWeb(
  llm: Pick<OpenAI, 'responses'>,
  model: string,
  query: string,
): Promise<string> {
  const res = await llm.responses.create(
    {
      model,
      instructions:
        'Search the web and answer in 2-3 short sentences for a voice assistant to read out. ' +
        'Give concrete numbers and say how fresh they are (date, source). No links, no markdown.',
      input: query,
      tools: [{ type: 'web_search' }],
      reasoning: { effort: 'low' },
    },
    { timeout: SEARCH_TIMEOUT_MS },
  );
  return res.output_text || 'Nothing found.';
}
