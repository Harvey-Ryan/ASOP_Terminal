// Desktop link (v1.66.0): /dashboard/link. Approve a desktop app's sign-in code
// (?code= from the app), see and sign out signed-in apps, choose which servers
// see the blueprints an app syncs, and which overlay alerts it shows.

import { useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Eye, Laptop, MonitorSmartphone, Bell, History } from 'lucide-react';
import { desktopActionWords, desktopResultWords, normalizeUserCode } from '@dem/shared';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { ApiError } from '@/api/client';
import { desktopApi, type OverlayPrefs } from '@/api/desktop';
import { ClaudeConnectionsCard } from '@/components/ClaudeConnectionsCard';
import { useAuth } from '@/hooks/useAuth';

const when = (iso: string) => new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });

function Heading({ icon: Icon, children }: { icon: typeof Laptop; children: React.ReactNode }) {
  return (
    <CardHeader className="pb-1">
      <CardTitle className="flex items-center gap-2 text-sm font-semibold uppercase tracking-wide text-muted-foreground">
        <Icon className="h-4 w-4" aria-hidden />
        {children}
      </CardTitle>
    </CardHeader>
  );
}

// ── Approve a code ────────────────────────────────────────────────────────────

function ApproveCard() {
  const qc = useQueryClient();
  const [params, setParams] = useSearchParams();
  const [typed, setTyped] = useState(params.get('code') ?? '');
  const [done, setDone] = useState<null | 'approved' | 'denied'>(null);
  const code = normalizeUserCode(params.get('code'));

  const pending = useQuery({
    queryKey: ['desktop-pending', code],
    queryFn: () => desktopApi.pending(code!),
    enabled: !!code && !done,
    retry: false,
    meta: { quietErrors: true },
  });
  const answer = useMutation({
    meta: { quietErrors: true },
    mutationFn: (approve: boolean) => desktopApi.answer(code!, approve),
    onSuccess: (_r, approve) => {
      setDone(approve ? 'approved' : 'denied');
      qc.invalidateQueries({ queryKey: ['desktop-devices'] });
    },
  });

  const err = (e: unknown) => (e instanceof ApiError ? e.message : 'Something went wrong. Try again.');

  return (
    <Card>
      <Heading icon={Laptop}>Sign in a desktop app</Heading>
      <CardContent className="space-y-3">
        {done === 'approved' && <p className="text-sm">Done. The app is signed in; you can go back to it now.</p>}
        {done === 'denied' && <p className="text-sm">Refused. That app isn&apos;t signed in.</p>}
        {!done && !code && (
          <form
            className="space-y-2"
            onSubmit={(e) => {
              e.preventDefault();
              const c = normalizeUserCode(typed);
              if (c) setParams({ code: c });
            }}
          >
            <p className="text-sm text-muted-foreground">
              Type the code the app shows. Only do this for an app you just started signing in yourself.
            </p>
            <div className="flex gap-2">
              <input
                value={typed}
                onChange={(e) => setTyped(e.target.value)}
                placeholder="ABCD-EFGH"
                aria-label="Sign-in code"
                autoComplete="off"
                spellCheck={false}
                className="h-9 w-40 rounded-md border border-input bg-background px-3 font-mono text-sm uppercase"
              />
              <Button size="sm" className="h-9" type="submit" disabled={!normalizeUserCode(typed)}>
                Check code
              </Button>
            </div>
          </form>
        )}
        {!done && code && pending.isLoading && <p className="text-sm text-muted-foreground">Checking {code}…</p>}
        {!done && code && pending.isError && (
          <div className="space-y-2">
            <p role="alert" className="text-sm text-red-400">
              {err(pending.error)}
            </p>
            <Button size="sm" variant="outline" onClick={() => setParams({})}>
              Type another code
            </Button>
          </div>
        )}
        {!done && pending.data && (
          <div className="space-y-3">
            <div className="rounded-md border border-border p-3 text-sm">
              <p>
                <span className="font-medium">{pending.data.label}</span>
                {pending.data.appVersion && (
                  <span className="text-muted-foreground"> (version {pending.data.appVersion})</span>
                )}{' '}
                is asking to sign in as you with code <span className="font-mono">{pending.data.userCode}</span>.
              </p>
              <p className="mt-1 text-xs text-muted-foreground">
                It will be able to sync your owned blueprints, look up who in your servers owns a blueprint, show your
                overlay alerts, events, loot and jobs, and, as you: sign you up for events or take you off them, take or
                leave jobs, and pick loot on your own draft turn. Every change it makes is listed on this page. It
                can&apos;t hand out loot, run sessions or change any settings. The code expires at{' '}
                {when(pending.data.expiresAt)}.
              </p>
            </div>
            {answer.isError && (
              <p role="alert" className="text-sm text-red-400">
                {err(answer.error)}
              </p>
            )}
            <div className="flex gap-2">
              <Button size="sm" disabled={answer.isPending} onClick={() => answer.mutate(true)}>
                Sign it in
              </Button>
              <Button size="sm" variant="outline" disabled={answer.isPending} onClick={() => answer.mutate(false)}>
                Refuse
              </Button>
            </div>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

// ── Signed-in apps ────────────────────────────────────────────────────────────

function DevicesCard() {
  const qc = useQueryClient();
  const { data: devices } = useQuery({ queryKey: ['desktop-devices'], queryFn: desktopApi.devices });
  const revoke = useMutation({
    mutationFn: desktopApi.revoke,
    onSuccess: () => qc.invalidateQueries({ queryKey: ['desktop-devices'] }),
  });
  return (
    <Card>
      <Heading icon={MonitorSmartphone}>Signed-in apps</Heading>
      <CardContent className="divide-y divide-border pt-0">
        {devices?.length === 0 && <p className="py-3 text-sm text-muted-foreground">No desktop apps are signed in.</p>}
        {devices?.map((d) => (
          <div key={d.id} className="flex items-center justify-between gap-4 py-3">
            <div className="min-w-0 flex-1">
              <p className="text-sm font-medium">
                {d.label}
                {d.appVersion && <span className="font-normal text-muted-foreground"> · {d.appVersion}</span>}
              </p>
              <p className="text-xs text-muted-foreground">
                Signed in {when(d.createdAt)} · last used {when(d.lastUsedAt)}
              </p>
            </div>
            <Button
              size="sm"
              variant="outline"
              className="h-7"
              disabled={revoke.isPending}
              onClick={() => revoke.mutate(d.id)}
            >
              Sign out
            </Button>
          </div>
        ))}
      </CardContent>
    </Card>
  );
}

// ── Where synced blueprints show ──────────────────────────────────────────────

function SharingCard() {
  const qc = useQueryClient();
  const { guilds } = useAuth();
  const { data } = useQuery({ queryKey: ['blueprint-sharing'], queryFn: desktopApi.sharing });
  const save = useMutation({
    mutationFn: desktopApi.setSharing,
    onSuccess: () => qc.invalidateQueries({ queryKey: ['blueprint-sharing'] }),
  });
  const asopGuilds = guilds.filter((g) => g.hasBotInstalled);
  if (!data || asopGuilds.length === 0) return null;
  const hidden = new Set(data.hiddenGuildIds);
  return (
    <Card>
      <Heading icon={Eye}>Where your blueprints show</Heading>
      <CardContent className="space-y-2">
        <p className="text-sm text-muted-foreground">
          You have {data.ownedCount} owned blueprint{data.ownedCount === 1 ? '' : 's'} synced from a desktop app.
          Members of the servers ticked here can see that you own them, as reported by your app.
        </p>
        {asopGuilds.map((g) => (
          <label key={g.id} className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={!hidden.has(g.id)}
              disabled={save.isPending}
              onChange={(e) => {
                const next = new Set(hidden);
                if (e.target.checked) next.delete(g.id);
                else next.add(g.id);
                save.mutate([...next]);
              }}
            />
            {g.name}
          </label>
        ))}
      </CardContent>
    </Card>
  );
}

// ── Overlay alerts ────────────────────────────────────────────────────────────

const ALERT_ROWS: { key: keyof OverlayPrefs; label: string; description: string }[] = [
  {
    key: 'overlayEventStarting',
    label: 'Event starting',
    description: 'A banner 15 minutes before an event you said yes to (not maybe).',
  },
  {
    key: 'overlayTradeRequest',
    label: 'Trade request',
    description: 'A banner when a buyer asks for one of your listings.',
  },
  {
    key: 'overlayLootOpen',
    label: 'Loot is open',
    description: 'A banner when loot opens for an event you said yes to.',
  },
];

function OverlayCard() {
  const qc = useQueryClient();
  const { data } = useQuery({ queryKey: ['overlay-prefs'], queryFn: desktopApi.overlayPrefs });
  const save = useMutation({
    mutationFn: desktopApi.setOverlayPrefs,
    onSuccess: () => qc.invalidateQueries({ queryKey: ['overlay-prefs'] }),
  });
  if (!data) return null;
  return (
    <Card>
      <Heading icon={Bell}>Overlay alerts</Heading>
      <CardContent className="divide-y divide-border pt-0">
        {ALERT_ROWS.map((r) => (
          <label key={r.key} className="flex items-center justify-between gap-4 py-3">
            <span className="min-w-0 flex-1">
              <span className="block text-sm font-medium">{r.label}</span>
              <span className="mt-0.5 block text-xs text-muted-foreground">{r.description}</span>
            </span>
            <input
              type="checkbox"
              checked={data[r.key]}
              disabled={save.isPending}
              onChange={(e) => save.mutate({ [r.key]: e.target.checked })}
            />
          </label>
        ))}
        <p className="py-3 text-xs text-muted-foreground">
          Dismissing an alert in one app dismisses it in every app you&apos;re signed in to.
        </p>
      </CardContent>
    </Card>
  );
}

// ── Recent actions from your apps ─────────────────────────────────────────────

function ActionsCard() {
  const { data } = useQuery({ queryKey: ['desktop-actions'], queryFn: desktopApi.actions });
  if (!data?.length) return null;
  return (
    <Card>
      <Heading icon={History}>Recent actions from your apps</Heading>
      <CardContent className="divide-y divide-border pt-0">
        {data.map((a) => (
          <div key={a.id} className="flex items-center justify-between gap-4 py-2.5">
            <div className="min-w-0 flex-1">
              <p className="text-sm font-medium">{desktopActionWords(a.action)}</p>
              <p className="text-xs text-muted-foreground">
                {when(a.at)} · {a.device ?? 'a signed-out app'}
              </p>
            </div>
            <span
              className={`text-xs ${a.result === 'ok' ? 'text-muted-foreground' : 'text-amber-600 dark:text-amber-400'}`}
            >
              {desktopResultWords(a.result)}
            </span>
          </div>
        ))}
        <p className="py-3 text-xs text-muted-foreground">
          Something here you didn&apos;t do? Sign that app out above.
        </p>
      </CardContent>
    </Card>
  );
}

export function DesktopLinkPage() {
  return (
    <div className="max-w-2xl space-y-4">
      <div>
        <h1 className="text-2xl font-bold tracking-tight">Desktop apps</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          Link a desktop app such as Smart Citizen to your ASOP account, to share your owned blueprints with your
          servers and get event and loot alerts in its overlay.
        </p>
      </div>
      <ApproveCard />
      <DevicesCard />
      <ClaudeConnectionsCard />
      <ActionsCard />
      <SharingCard />
      <OverlayCard />
    </div>
  );
}
