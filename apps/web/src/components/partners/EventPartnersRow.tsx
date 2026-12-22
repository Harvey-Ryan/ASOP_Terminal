// Partner API (v1.80.0): the event page's "Partners" row, under "Shared With",
// for the host's event creators. Each partner of the server, whether it sees
// this event, and Share / Take back. Partners in "all events" mode see every
// event unless taken back; the others only events shared with them. Taking an
// event back is only possible before it starts, and removes the sign-ups that
// partner made. Hidden when the Partner API is off or the server has no partners.

import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { eventNotStarted, type EventDto } from '@dem/shared';
import { partnersApi } from '@/api/partners';
import { settingsApi } from '@/api/settings';
import { ApiError } from '@/api/client';

const btnCls =
  'px-2 py-0.5 rounded text-[11px] font-bold uppercase tracking-wide bg-primary-foreground/10 transition-colors disabled:opacity-50';

export function EventPartnersRow({
  guildId,
  event,
  rowCls,
  labelCls,
}: {
  guildId: string;
  event: EventDto;
  rowCls: string;
  labelCls: string;
}) {
  const qc = useQueryClient();
  const perms = useQuery({
    queryKey: ['my-permissions', guildId],
    queryFn: () => settingsApi.getMyPermissions(guildId),
  });
  const on = !!perms.data?.partnersAvailable;
  const q = useQuery({
    queryKey: ['event-partners', guildId, event.id],
    queryFn: () => partnersApi.forEvent(guildId, event.id),
    enabled: on,
    retry: false,
  });
  const [error, setError] = useState<string | null>(null);
  const refresh = () => {
    setError(null);
    void qc.invalidateQueries({ queryKey: ['event-partners', guildId, event.id] });
    void qc.invalidateQueries({ queryKey: ['events', guildId] });
  };
  const failed = (e: unknown) =>
    setError(e instanceof ApiError || e instanceof Error ? e.message : 'Something went wrong.');
  const share = useMutation({
    mutationFn: (partnerId: string) => partnersApi.share(guildId, event.id, partnerId),
    onSuccess: refresh,
    onError: failed,
  });
  const unshare = useMutation({
    mutationFn: (partnerId: string) => partnersApi.unshare(guildId, event.id, partnerId),
    onSuccess: refresh,
    onError: failed,
  });

  if (!on || !q.data || q.data.length === 0) return null;
  const open = event.status === 'PENDING' || event.status === 'ACTIVE';
  const canTakeBack = eventNotStarted(event, new Date());
  const busy = share.isPending || unshare.isPending;

  return (
    <div className={rowCls}>
      <span className={labelCls}>Partners</span>
      <div className="flex-1 space-y-2">
        {q.data.map((p) => (
          <div key={p.partnerId} className="flex flex-wrap items-center gap-2">
            <span className="text-lg font-medium">{p.name}</span>
            <span className="text-[11px] font-bold uppercase tracking-wide opacity-60">{p.tag}</span>
            {p.status === 'suspended' ? (
              <span className="text-[11px] font-bold uppercase tracking-wide text-red-300">Suspended</span>
            ) : p.shared ? (
              <span className="text-[11px] font-bold uppercase tracking-wide text-green-400">Sees it</span>
            ) : (
              <span className="text-[11px] font-bold uppercase tracking-wide opacity-50">Not shared</span>
            )}
            {p.shareMode === 'auto' && (
              <span
                className="text-[11px] uppercase tracking-wide opacity-50"
                title="This partner sees all your events"
              >
                All events
              </span>
            )}
            {p.signups > 0 && (
              <span className="text-[11px] opacity-70">
                {p.signups} sign-up{p.signups === 1 ? '' : 's'}
              </span>
            )}
            {open && p.status === 'active' && (
              <div className="ml-auto flex gap-1">
                {!p.shared && (
                  <button
                    className={`${btnCls} hover:bg-primary-foreground/20`}
                    disabled={busy}
                    onClick={() => share.mutate(p.partnerId)}
                  >
                    Share
                  </button>
                )}
                {p.shared && canTakeBack && (
                  <button
                    className={`${btnCls} hover:bg-red-500/30`}
                    disabled={busy}
                    onClick={() => {
                      const signUps =
                        p.signups === 0
                          ? 'They have no sign-ups on it.'
                          : `The ${p.signups} sign-up${p.signups === 1 ? '' : 's'} they made will come off the roster.`;
                      const repeats = event.recurType ? ' It applies to the later repeats too.' : '';
                      if (confirm(`Take "${event.name}" back from ${p.name}?\n\n${signUps}${repeats}`))
                        unshare.mutate(p.partnerId);
                    }}
                  >
                    Take back
                  </button>
                )}
              </div>
            )}
          </div>
        ))}
        {error && <p className="text-sm text-red-300">{error}</p>}
        <p className="text-xs opacity-60">
          Partners are orgs whose own tools read your shared events.{' '}
          <Link to={`/dashboard/servers/${guildId}/settings/partners`} className="underline">
            Manage partners
          </Link>
        </p>
      </div>
    </div>
  );
}
