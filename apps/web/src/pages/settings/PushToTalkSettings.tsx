// Automatic push-to-talk on Org Settings (v1.84.0). Rules: packages/shared/src/pushToTalk.ts
import { X } from 'lucide-react';
import {
  PTT_CHANNELS_MAX,
  PTT_THRESHOLD_DEFAULT,
  PTT_THRESHOLD_MAX,
  PTT_THRESHOLD_MIN,
  pttReleaseAt,
} from '@dem/shared';
import type { DiscordChannel, GuildSettingsData } from '@/api/settings';
import { ToggleSwitch } from '@/components/settings/SettingsControls';

export type PushToTalkForm = Pick<
  GuildSettingsData,
  'pttAutoEnabled' | 'pttThreshold' | 'pttChannelIds' | 'pttEventVcs'
>;

export const PTT_FORM_DEFAULT: PushToTalkForm = {
  pttAutoEnabled: false,
  pttThreshold: PTT_THRESHOLD_DEFAULT,
  pttChannelIds: [],
  pttEventVcs: false,
};

export const pttFormOf = (s: GuildSettingsData): PushToTalkForm => ({
  pttAutoEnabled: s.pttAutoEnabled ?? false,
  pttThreshold: s.pttThreshold ?? PTT_THRESHOLD_DEFAULT,
  pttChannelIds: s.pttChannelIds ?? [],
  pttEventVcs: s.pttEventVcs ?? false,
});

const THRESHOLDS = Array.from({ length: PTT_THRESHOLD_MAX - PTT_THRESHOLD_MIN + 1 }, (_, i) => i + PTT_THRESHOLD_MIN);
const selectCls =
  'rounded-md border border-input bg-background px-3 py-2 text-sm text-foreground shadow-sm focus:outline-none focus:ring-2 focus:ring-ring';

export function PushToTalkSettings({
  channels,
  value,
  onChange,
}: {
  channels: DiscordChannel[];
  value: PushToTalkForm;
  onChange: (v: PushToTalkForm) => void;
}) {
  const set = (p: Partial<PushToTalkForm>) => onChange({ ...value, ...p });
  const category = (c: DiscordChannel) => channels.find((x) => x.id === c.parent_id)?.name;
  const voice = channels.filter((c) => c.type === 2);
  const free = voice.filter((c) => !value.pttChannelIds.includes(c.id));
  const releaseAt = pttReleaseAt(value.pttThreshold);

  return (
    <div className="space-y-3">
      <ToggleSwitch
        checked={value.pttAutoEnabled}
        onChange={(v) => set({ pttAutoEnabled: v })}
        label="Automatic Push-to-Talk"
        description="Busy voice channels switch to push-to-talk by themselves, and back to voice activity when they quiet down."
        tooltip="The bot takes “Use Voice Activity” away from @everyone in the channel and says so in its chat. Server administrators, and roles you allow Use Voice Activity on the channel itself, can still use voice activity. Channels you made push-to-talk yourself stay that way."
      />
      {value.pttAutoEnabled && (
        <div className="space-y-4 rounded-md border border-border p-3">
          <div className="space-y-1">
            <label className="flex flex-wrap items-center gap-2 text-sm" htmlFor="ptt-threshold">
              Switch on at
              <select
                id="ptt-threshold"
                value={value.pttThreshold}
                onChange={(e) => set({ pttThreshold: Number(e.target.value) })}
                className={selectCls}
              >
                {THRESHOLDS.map((n) => (
                  <option key={n} value={n}>
                    {n}
                  </option>
                ))}
              </select>
              people
            </label>
            <p className="text-xs text-muted-foreground">
              Switches off when {releaseAt === 1 ? '1 person is' : `${releaseAt} or fewer are`} left. Bots don't count.
            </p>
          </div>

          <div className="space-y-2">
            <p className="text-sm font-medium">Voice channels</p>
            {value.pttChannelIds.length > 0 && (
              <div className="flex flex-wrap gap-2">
                {value.pttChannelIds.map((id) => {
                  const name = voice.find((c) => c.id === id)?.name ?? 'Deleted channel';
                  return (
                    <span
                      key={id}
                      className="inline-flex items-center gap-1.5 rounded-full border border-border bg-card px-3 py-1 text-sm font-medium"
                    >
                      {name}
                      <button
                        type="button"
                        onClick={() => set({ pttChannelIds: value.pttChannelIds.filter((x) => x !== id) })}
                        className="ml-0.5 text-muted-foreground transition-colors hover:text-destructive"
                        aria-label={`Remove ${name}`}
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                    </span>
                  );
                })}
              </div>
            )}
            {free.length > 0 && value.pttChannelIds.length < PTT_CHANNELS_MAX && (
              <select
                aria-label="Add a voice channel"
                value=""
                onChange={(e) => e.target.value && set({ pttChannelIds: [...value.pttChannelIds, e.target.value] })}
                className={`w-full ${selectCls}`}
              >
                <option value="">Add a voice channel…</option>
                {free.map((c) => (
                  <option key={c.id} value={c.id}>
                    {category(c) ? `${category(c)} / ${c.name}` : c.name}
                  </option>
                ))}
              </select>
            )}
          </div>

          <ToggleSwitch
            checked={value.pttEventVcs}
            onChange={(v) => set({ pttEventVcs: v })}
            label="Event voice channels too"
            description="Events can also be push-to-talk from the start, whatever their size: that switch is on each event."
          />
          {value.pttChannelIds.length === 0 && !value.pttEventVcs && (
            <p className="text-xs text-amber-500">Choose at least one channel, or nothing will switch.</p>
          )}
        </div>
      )}
    </div>
  );
}
