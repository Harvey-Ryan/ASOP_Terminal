// Push-to-talk in voice channels (v1.84.0): forced by denying @everyone "Use
// Voice Activity" on the channel, either because an event asks for it or
// because the channel got busy. Pure rules only; the bot's
// services/pushToTalkService.ts applies them. docs/features/events/push-to-talk.md

/** People in a channel before push-to-talk switches on. */
export const PTT_THRESHOLD_MIN = 2;
export const PTT_THRESHOLD_MAX = 99;
export const PTT_THRESHOLD_DEFAULT = 10;
/** Voice channels a server can choose. */
export const PTT_CHANNELS_MAX = 50;

/**
 * Voice activity comes back once this few people are left: two below the
 * threshold, so one person hopping in and out doesn't flip it back and forth.
 */
export function pttReleaseAt(threshold: number): number {
  return Math.max(1, threshold - 2);
}

/** Whether a busy channel should be push-to-talk, given whether we already made it so. */
export function pttBusy(people: number, threshold: number, alreadyOn: boolean): boolean {
  return alreadyOn ? people > pttReleaseAt(threshold) : people >= threshold;
}

export interface PttRules {
  /** The server switched automatic push-to-talk on */
  autoEnabled: boolean;
  threshold: number;
  /** Channels it chose */
  channelIds: readonly string[];
  /** Also event voice channels */
  eventVcs: boolean;
}

export interface PttChannelState {
  channelId: string;
  /** People in it, bots left out */
  people: number;
  /** ASOP made it push-to-talk and hasn't undone it */
  locked: boolean;
  /** The event it belongs to (null = not an event's channel), and that event's own switch */
  event: { ptt: boolean } | null;
}

/** Why a channel should be push-to-talk now: its event says so, it's busy, or null for voice activity. */
export function pttReason(rules: PttRules, ch: PttChannelState): 'event' | 'busy' | null {
  if (ch.event?.ptt) return 'event';
  const covered = rules.autoEnabled && (rules.channelIds.includes(ch.channelId) || (rules.eventVcs && !!ch.event));
  return covered && pttBusy(ch.people, rules.threshold, ch.locked) ? 'busy' : null;
}

/** The stored channel list (JSON), without anything that isn't a Discord id. */
export function parsePttChannelIds(json: string | null | undefined): string[] {
  try {
    const v = JSON.parse(json || '[]') as unknown;
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && /^\d{5,25}$/.test(x)) : [];
  } catch {
    return [];
  }
}
