// The board's Relay button: relay's whole pipeline (`relay run` from n8agrin/relay) on one PR, in the
// background. relay works in its own clone of the repo, never in your checkouts, and posts what it finds
// on the PR itself, so it only starts on a click. It runs like a config action, so the board shows it the same way.
import { startAction, type Run } from './actions';
import { loadConfig } from './config';
import type { ReviewPR } from './github';

export const RELAY_RUN = ['relay', 'run', '--repo', '{repo}', '{number}'];

export async function startRelay(pr: ReviewPR): Promise<Run> {
  const { relay } = await loadConfig();
  if (!relay) throw new Error('relay is off. Add "relay": {} to your config to run it from the board.');
  return startAction({ key: 'relay', label: 'relay', command: relay.command?.length ? relay.command : RELAY_RUN }, pr);
}
