// Partner API (v1.80.0), for the server's admins: orgs whose own tools read
// your shared events and rosters, sign their own members up and propose
// events. Add a partner, give it keys (each shown once), an optional webhook
// (its secret shown once), see its calls, and answer its proposals.
// Which events a partner sees is set on each event (its Partners row) or by
// "All our events". Design: docs/features/partners/partner-api.md.

import { useState } from 'react';
import { useParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, Copy, Handshake, KeyRound, ShieldCheck, Trash2, Webhook } from 'lucide-react';
import { PARTNER_SCOPES, type HostProposalDto, type PartnerAdminDto, type PartnerScope } from '@dem/shared';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { partnersApi, type PartnerInputBody } from '@/api/partners';
import { ApiError } from '@/api/client';

const inputCls =
  'w-full rounded-md border border-input bg-background px-3 py-2 text-sm text-foreground shadow-sm focus:outline-none focus:ring-2 focus:ring-ring';
const errText = (e: unknown) => (e instanceof ApiError || e instanceof Error ? e.message : 'Something went wrong.');
const when = (iso: string | null) =>
  iso ? new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : '';

const SCOPE_SHORT: Record<PartnerScope, string> = {
  'events:read': 'Events',
  'roster:read': 'Rosters',
  'roster:write': 'Sign-ups',
  'proposals:write': 'Proposals',
};
const SCOPE_TEXT: Record<PartnerScope, string> = {
  'events:read': 'Read shared events and the change feed',
  'roster:read': 'Read rosters',
  'roster:write': 'Sign their members up or out',
  'proposals:write': 'Propose events',
};

type Note = { ok: boolean; text: string } | null;

/** A secret shown once, with a copy button; it's gone when the page closes. */
function ShownOnce({ label, value, onDone }: { label: string; value: string; onDone: () => void }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="space-y-2 rounded-md border border-amber-500/40 bg-amber-500/10 p-3">
      <p className="text-sm font-medium text-amber-200">{label}</p>
      <div className="flex items-center gap-2">
        <code className="min-w-0 flex-1 break-all rounded bg-background px-2 py-1.5 text-xs">{value}</code>
        <Button
          size="sm"
          variant="outline"
          type="button"
          onClick={() => {
            void navigator.clipboard?.writeText(value).then(() => setCopied(true));
          }}
        >
          <Copy className="mr-1 h-3.5 w-3.5" /> {copied ? 'Copied' : 'Copy'}
        </Button>
      </div>
      <p className="text-xs text-amber-200/80">
        This is the only time it's shown. Send it to the partner privately. If it's lost, make a new one and revoke this
        one.
      </p>
      <Button size="sm" type="button" onClick={onDone}>
        I've saved it
      </Button>
    </div>
  );
}

export function PartnersSettingsPage() {
  const { guildId } = useParams<{ guildId: string }>();
  const g = guildId!;
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['partners', g], queryFn: () => partnersApi.list(g), retry: false });
  const proposals = useQuery({
    queryKey: ['partner-proposals', g],
    queryFn: () => partnersApi.proposals(g, 'pending'),
    enabled: q.isSuccess,
  });
  const [note, setNote] = useState<Note>(null);
  const refresh = () => void qc.invalidateQueries({ queryKey: ['partners', g] });

  if (q.isError) {
    const off = q.error instanceof ApiError && q.error.status === 404;
    return (
      <div className="max-w-2xl space-y-2">
        <h1 className="text-2xl font-bold tracking-tight">Partners</h1>
        <p className="text-sm text-muted-foreground">
          {off ? "The Partner API isn't switched on for ASOP yet." : errText(q.error)}
        </p>
      </div>
    );
  }
  if (!q.data)
    return (
      <div className="max-w-3xl space-y-4">
        <Skeleton className="h-10 w-48" />
        <Skeleton className="h-64" />
      </div>
    );

  return (
    <div className="max-w-3xl space-y-4">
      <div>
        <h1 className="flex items-center gap-2 text-2xl font-bold tracking-tight">
          <Handshake className="h-6 w-6" /> Partners
        </h1>
        <p className="mt-0.5 text-sm text-muted-foreground">
          Partners are orgs that run their own tools. With a key from you, a partner's tool can read the events you
          share with it and their rosters, sign its own members up or out (with your role limits and waitlists), and
          propose events for your officers to approve. It never sees other orgs' members' Discord ids, can't change
          anyone else's sign-up, and can't edit or cancel your events. Orgs that use ASOP themselves can also be{' '}
          <a href={`/dashboard/servers/${g}/settings/allies`} className="underline">
            allies
          </a>
          .{' '}
          <a href="/api/v1/partner/openapi.json" target="_blank" rel="noreferrer" className="underline">
            API description for their developers
          </a>
          .
        </p>
      </div>

      {note && (
        <p className={note.ok ? 'text-sm text-emerald-400' : 'text-sm text-destructive'} role="status">
          {note.text}
        </p>
      )}

      {(proposals.data?.length ?? 0) > 0 && <ProposalQueue guildId={g} proposals={proposals.data!} setNote={setNote} />}

      {q.data.map((p) => (
        <PartnerCard key={p.id} guildId={g} partner={p} setNote={setNote} onChanged={refresh} />
      ))}

      <AddPartner guildId={g} setNote={setNote} onAdded={refresh} first={q.data.length === 0} />
    </div>
  );
}

function AddPartner({
  guildId,
  setNote,
  onAdded,
  first,
}: {
  guildId: string;
  setNote: (n: Note) => void;
  onAdded: () => void;
  first: boolean;
}) {
  const [form, setForm] = useState({ name: '', tag: '', discordGuildId: '', shareMode: 'pick' as 'pick' | 'auto' });
  const add = useMutation({
    mutationFn: () =>
      partnersApi.create(guildId, {
        name: form.name,
        tag: form.tag,
        discordGuildId: form.discordGuildId.trim() || null,
        shareMode: form.shareMode,
      }),
    onSuccess: (p) => {
      setForm({ name: '', tag: '', discordGuildId: '', shareMode: 'pick' });
      setNote({ ok: true, text: `${p.name} added. Make a key for them below.` });
      onAdded();
    },
    onError: (e) => setNote({ ok: false, text: errText(e) }),
  });
  return (
    <Card>
      <CardHeader className="pb-2">
        <CardTitle className="text-base">{first ? 'Add your first partner' : 'Add a partner'}</CardTitle>
      </CardHeader>
      <CardContent>
        <form
          className="grid gap-3 sm:grid-cols-2"
          onSubmit={(e) => {
            e.preventDefault();
            add.mutate();
          }}
        >
          <div className="space-y-1">
            <label htmlFor="p-name" className="text-sm font-medium">
              Org name
            </label>
            <input
              id="p-name"
              className={inputCls}
              maxLength={100}
              value={form.name}
              onChange={(e) => setForm({ ...form, name: e.target.value })}
            />
          </div>
          <div className="space-y-1">
            <label htmlFor="p-tag" className="text-sm font-medium">
              Tag <span className="font-normal text-muted-foreground">(shown on rosters)</span>
            </label>
            <input
              id="p-tag"
              className={inputCls}
              maxLength={12}
              value={form.tag}
              onChange={(e) => setForm({ ...form, tag: e.target.value.replace(/[^A-Za-z0-9_-]/g, '') })}
            />
          </div>
          <div className="space-y-1">
            <label htmlFor="p-discord" className="text-sm font-medium">
              Their Discord server id <span className="font-normal text-muted-foreground">(optional)</span>
            </label>
            <input
              id="p-discord"
              className={inputCls}
              inputMode="numeric"
              value={form.discordGuildId}
              onChange={(e) => setForm({ ...form, discordGuildId: e.target.value.replace(/\D/g, '') })}
            />
            <p className="text-xs text-muted-foreground">
              Sign-ups from that server count as theirs, and roles kept for that server are theirs to fill.
            </p>
          </div>
          <ShareModeField id="p-mode" value={form.shareMode} onChange={(v) => setForm({ ...form, shareMode: v })} />
          <div className="sm:col-span-2">
            <Button size="sm" type="submit" disabled={!form.name.trim() || !form.tag || add.isPending}>
              {add.isPending ? 'Adding…' : 'Add partner'}
            </Button>
          </div>
        </form>
      </CardContent>
    </Card>
  );
}

function ShareModeField({
  id,
  value,
  onChange,
}: {
  id: string;
  value: 'pick' | 'auto';
  onChange: (v: 'pick' | 'auto') => void;
}) {
  return (
    <div className="space-y-1">
      <label htmlFor={id} className="text-sm font-medium">
        Which events they see
      </label>
      <select id={id} className={inputCls} value={value} onChange={(e) => onChange(e.target.value as 'pick' | 'auto')}>
        <option value="pick">Only events we share with them</option>
        <option value="auto">All our events</option>
      </select>
      <p className="text-xs text-muted-foreground">
        {value === 'auto'
          ? 'Every event of this server, unless you take one back on the event.'
          : 'Share each event from its Partners row on the event.'}
      </p>
    </div>
  );
}

function PartnerCard({
  guildId,
  partner: p,
  setNote,
  onChanged,
}: {
  guildId: string;
  partner: PartnerAdminDto;
  setNote: (n: Note) => void;
  onChanged: () => void;
}) {
  const [edit, setEdit] = useState({ shareMode: p.shareMode, discordGuildId: p.discordGuildId ?? '' });
  const [showCalls, setShowCalls] = useState(false);
  const failed = (e: unknown) => setNote({ ok: false, text: errText(e) });
  const update = useMutation({
    mutationFn: (body: PartnerInputBody) => partnersApi.update(guildId, p.id, body),
    onSuccess: () => {
      setNote({ ok: true, text: 'Saved.' });
      onChanged();
    },
    onError: failed,
  });
  const remove = useMutation({
    mutationFn: () => partnersApi.remove(guildId, p.id),
    onSuccess: (r) => {
      setNote({
        ok: true,
        text: `${p.name} removed${r.removedSignups ? `, with ${r.removedSignups} of their sign-ups` : ''}.`,
      });
      onChanged();
    },
    onError: failed,
  });
  const dirty = edit.shareMode !== p.shareMode || (edit.discordGuildId || null) !== p.discordGuildId;
  const suspended = p.status === 'suspended';

  return (
    <Card>
      <CardHeader className="pb-2">
        <CardTitle className="flex flex-wrap items-center gap-2 text-base">
          {p.name}
          <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs">{p.tag}</span>
          {suspended ? (
            <span className="text-xs font-semibold uppercase tracking-wide text-destructive">Suspended</span>
          ) : (
            <span className="text-xs font-semibold uppercase tracking-wide text-emerald-400">Active</span>
          )}
          <span className="ml-auto flex gap-2">
            <Button
              size="sm"
              variant="outline"
              disabled={update.isPending}
              onClick={() => {
                if (
                  suspended ||
                  confirm(`Suspend ${p.name}? Their keys and webhook stop working until you resume them.`)
                )
                  update.mutate({ status: suspended ? 'active' : 'suspended' });
              }}
            >
              {suspended ? 'Resume' : 'Suspend'}
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={remove.isPending}
              onClick={() => {
                const typed = prompt(
                  `Remove ${p.name}? Their keys, webhook and proposals go, and their sign-ups come off your open events.\n\nType ${p.tag} to confirm.`,
                );
                if (typed === p.tag) remove.mutate();
              }}
            >
              <Trash2 className="h-3.5 w-3.5" />
            </Button>
          </span>
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-5">
        <div className="grid gap-3 sm:grid-cols-2">
          <ShareModeField
            id={`mode-${p.id}`}
            value={edit.shareMode}
            onChange={(v) => setEdit({ ...edit, shareMode: v })}
          />
          <div className="space-y-1">
            <label htmlFor={`discord-${p.id}`} className="text-sm font-medium">
              Their Discord server id
            </label>
            <input
              id={`discord-${p.id}`}
              className={inputCls}
              inputMode="numeric"
              value={edit.discordGuildId}
              onChange={(e) => setEdit({ ...edit, discordGuildId: e.target.value.replace(/\D/g, '') })}
            />
          </div>
          <div className="sm:col-span-2">
            <Button
              size="sm"
              disabled={!dirty || update.isPending}
              onClick={() =>
                update.mutate({ shareMode: edit.shareMode, discordGuildId: edit.discordGuildId.trim() || null })
              }
            >
              Save
            </Button>
          </div>
        </div>

        <Keys guildId={guildId} partner={p} setNote={setNote} onChanged={onChanged} />
        <PartnerWebhook guildId={guildId} partner={p} setNote={setNote} onChanged={onChanged} />

        <div className="space-y-2">
          <Button size="sm" variant="ghost" className="px-0" onClick={() => setShowCalls(!showCalls)}>
            {showCalls ? 'Hide recent calls' : 'Show recent calls'}
          </Button>
          {showCalls && <Calls guildId={guildId} partnerId={p.id} />}
        </div>
      </CardContent>
    </Card>
  );
}

function Keys({
  guildId,
  partner: p,
  setNote,
  onChanged,
}: {
  guildId: string;
  partner: PartnerAdminDto;
  setNote: (n: Note) => void;
  onChanged: () => void;
}) {
  const [label, setLabel] = useState('');
  const [scopes, setScopes] = useState<PartnerScope[]>([...PARTNER_SCOPES]);
  const [days, setDays] = useState('365');
  const [made, setMade] = useState<string | null>(null);
  const create = useMutation({
    mutationFn: () =>
      partnersApi.createKey(guildId, p.id, {
        label: label.trim(),
        scopes,
        ...(days ? { expiresInDays: Number(days) } : {}),
      }),
    onSuccess: (k) => {
      setMade(k.key);
      setLabel('');
      onChanged();
    },
    onError: (e) => setNote({ ok: false, text: errText(e) }),
  });
  const revoke = useMutation({
    mutationFn: (keyId: string) => partnersApi.revokeKey(guildId, p.id, keyId),
    onSuccess: () => {
      setNote({ ok: true, text: 'Key revoked. It stops working at once.' });
      onChanged();
    },
    onError: (e) => setNote({ ok: false, text: errText(e) }),
  });
  const live = p.keys.filter((k) => !k.revokedAt);

  return (
    <div className="space-y-3">
      <h3 className="flex items-center gap-2 text-sm font-semibold">
        <KeyRound className="h-4 w-4" /> Keys
      </h3>
      {live.length === 0 ? (
        <p className="text-sm text-muted-foreground">No keys yet: their tool can't connect until you make one.</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="text-left text-xs text-muted-foreground">
              <tr>
                <th className="py-1 pr-3 font-medium">Key</th>
                <th className="py-1 pr-3 font-medium">Can</th>
                <th className="py-1 pr-3 font-medium">Last used</th>
                <th className="py-1 pr-3 font-medium">Expires</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {live.map((k) => (
                <tr key={k.id} className="border-t border-border/50 align-top">
                  <td className="py-1.5 pr-3">
                    <div className="whitespace-nowrap">{k.label}</div>
                    <div className="font-mono text-xs text-muted-foreground">asop_pk_{k.prefix}…</div>
                  </td>
                  <td className="py-1.5 pr-3 text-xs" title={k.scopes.map((s) => SCOPE_TEXT[s]).join('\n')}>
                    {k.scopes.map((s) => SCOPE_SHORT[s]).join(', ')}
                  </td>
                  <td className="py-1.5 pr-3 text-xs whitespace-nowrap">
                    {k.lastUsedAt ? when(k.lastUsedAt) : 'Never'}
                  </td>
                  <td className="py-1.5 pr-3 text-xs whitespace-nowrap">{k.expiresAt ? when(k.expiresAt) : 'Never'}</td>
                  <td className="py-1.5 text-right">
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={revoke.isPending}
                      onClick={() => {
                        if (confirm(`Revoke "${k.label}"? Their tool stops working until it gets a new key.`))
                          revoke.mutate(k.id);
                      }}
                    >
                      Revoke
                    </Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {made ? (
        <ShownOnce label="The new key" value={made} onDone={() => setMade(null)} />
      ) : (
        <form
          className="space-y-2 rounded-md border border-border/60 p-3"
          autoComplete="off"
          onSubmit={(e) => {
            e.preventDefault();
            if (label.trim() && scopes.length) create.mutate();
          }}
        >
          <p className="text-sm font-medium">New key</p>
          <div className="grid gap-3 sm:grid-cols-2">
            <input
              aria-label="Key label"
              className={inputCls}
              maxLength={60}
              placeholder="Label, e.g. their bot"
              value={label}
              onChange={(e) => setLabel(e.target.value)}
            />
            <select aria-label="Expires" className={inputCls} value={days} onChange={(e) => setDays(e.target.value)}>
              <option value="30">Expires in 30 days</option>
              <option value="90">Expires in 90 days</option>
              <option value="365">Expires in a year</option>
              <option value="">Never expires</option>
            </select>
          </div>
          <fieldset className="grid gap-1 sm:grid-cols-2">
            <legend className="sr-only">What the key can do</legend>
            {PARTNER_SCOPES.map((s) => (
              <label key={s} className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={scopes.includes(s)}
                  onChange={(e) =>
                    setScopes(
                      e.target.checked
                        ? PARTNER_SCOPES.filter((x) => x === s || scopes.includes(x))
                        : scopes.filter((x) => x !== s),
                    )
                  }
                />
                {SCOPE_TEXT[s]}
              </label>
            ))}
          </fieldset>
          <Button size="sm" type="submit" disabled={!label.trim() || !scopes.length || create.isPending}>
            {create.isPending ? 'Making…' : 'Make key'}
          </Button>
        </form>
      )}
      <div className="flex items-start gap-2 rounded-md bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
        <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-emerald-400" />
        <span>
          ASOP keeps only a fingerprint of each key, so nobody can see it again: not you, other admins or the ASOP team.
          Every call a key makes is logged below, and you can revoke it at any time.
        </span>
      </div>
    </div>
  );
}

function PartnerWebhook({
  guildId,
  partner: p,
  setNote,
  onChanged,
}: {
  guildId: string;
  partner: PartnerAdminDto;
  setNote: (n: Note) => void;
  onChanged: () => void;
}) {
  const [url, setUrl] = useState('');
  const [secret, setSecret] = useState<string | null>(null);
  const failed = (e: unknown) => setNote({ ok: false, text: errText(e) });
  const save = useMutation({
    mutationFn: () => partnersApi.setWebhook(guildId, p.id, url.trim()),
    onSuccess: (w) => {
      setSecret(w.secret);
      setUrl('');
      onChanged();
    },
    onError: failed,
  });
  const toggle = useMutation({
    mutationFn: (active: boolean) => partnersApi.switchWebhook(guildId, p.id, active),
    onSuccess: (w) => {
      setNote({ ok: true, text: w.active ? 'Webhook switched on.' : 'Webhook switched off.' });
      onChanged();
    },
    onError: failed,
  });
  const remove = useMutation({
    mutationFn: () => partnersApi.removeWebhook(guildId, p.id),
    onSuccess: () => {
      setNote({ ok: true, text: 'Webhook removed.' });
      onChanged();
    },
    onError: failed,
  });
  const w = p.webhook;

  return (
    <div className="space-y-3">
      <h3 className="flex items-center gap-2 text-sm font-semibold">
        <Webhook className="h-4 w-4" /> Webhook <span className="font-normal text-muted-foreground">(optional)</span>
      </h3>
      <p className="text-xs text-muted-foreground">
        If their tool runs on a server, ASOP can tell it about changes as they happen, instead of it asking every few
        minutes. Each delivery is signed with a secret only they hold.
      </p>
      {w && (
        <div className="space-y-1 text-sm">
          <p className="break-all font-mono text-xs">{w.url}</p>
          {w.active ? (
            <p className="text-emerald-400">
              On{w.lastSuccessAt ? `, last delivered ${when(w.lastSuccessAt)}` : ', nothing delivered yet'}.
            </p>
          ) : (
            <p className="flex items-center gap-1 text-amber-300">
              <AlertTriangle className="h-3.5 w-3.5" /> Off{w.disabledAt ? ` since ${when(w.disabledAt)}` : ''}.
            </p>
          )}
          {w.lastError && (
            <p className="text-xs text-amber-300">
              Last problem: {w.lastError}
              {w.failures ? ` (${w.failures} failed in a row)` : ''}
            </p>
          )}
          <div className="flex gap-2 pt-1">
            <Button size="sm" variant="outline" disabled={toggle.isPending} onClick={() => toggle.mutate(!w.active)}>
              {w.active ? 'Switch off' : 'Switch on again'}
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={remove.isPending}
              onClick={() => {
                if (confirm('Remove the webhook? Their tool can still ask for changes itself.')) remove.mutate();
              }}
            >
              Remove
            </Button>
          </div>
        </div>
      )}
      {secret ? (
        <ShownOnce label="The webhook's signing secret" value={secret} onDone={() => setSecret(null)} />
      ) : (
        <form
          className="flex flex-wrap gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (url.trim()) save.mutate();
          }}
        >
          <input
            aria-label="Webhook address"
            className={`${inputCls} min-w-0 flex-1`}
            placeholder="https://their-tool.example/asop-webhook"
            value={url}
            onChange={(e) => setUrl(e.target.value)}
          />
          <Button size="sm" type="submit" disabled={!url.trim() || save.isPending}>
            {save.isPending ? 'Saving…' : w ? 'Replace' : 'Save'}
          </Button>
        </form>
      )}
      {w && !secret && (
        <p className="text-xs text-muted-foreground">Replacing it makes a new secret; the old one stops working.</p>
      )}
    </div>
  );
}

function Calls({ guildId, partnerId }: { guildId: string; partnerId: string }) {
  const q = useQuery({
    queryKey: ['partner-calls', guildId, partnerId],
    queryFn: () => partnersApi.calls(guildId, partnerId),
  });
  if (!q.data) return <Skeleton className="h-24" />;
  if (q.data.length === 0) return <p className="text-sm text-muted-foreground">No calls in the last 30 days.</p>;
  return (
    <div className="max-h-72 overflow-auto">
      <table className="w-full text-xs">
        <thead className="sticky top-0 bg-card text-left text-muted-foreground">
          <tr>
            <th className="py-1 pr-3 font-medium">When</th>
            <th className="py-1 pr-3 font-medium">Key</th>
            <th className="py-1 pr-3 font-medium">Call</th>
            <th className="py-1 pr-3 font-medium">Answer</th>
          </tr>
        </thead>
        <tbody>
          {q.data.map((c, i) => (
            <tr key={i} className="border-t border-border/50">
              <td className="py-1 pr-3 whitespace-nowrap">{when(c.at)}</td>
              <td className="py-1 pr-3">{c.key ?? '—'}</td>
              <td className="py-1 pr-3 font-mono">
                {c.method} {c.path.replace('/api/v1/partner', '')}
              </td>
              <td className={`py-1 pr-3 ${c.status >= 400 ? 'text-amber-300' : ''}`}>
                {c.status} · {c.ms} ms
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function ProposalQueue({
  guildId,
  proposals,
  setNote,
}: {
  guildId: string;
  proposals: HostProposalDto[];
  setNote: (n: Note) => void;
}) {
  const qc = useQueryClient();
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ['partner-proposals', guildId] });
    void qc.invalidateQueries({ queryKey: ['events', guildId] });
  };
  const approve = useMutation({
    mutationFn: (id: string) => partnersApi.approve(guildId, id),
    onSuccess: (p) => {
      setNote({ ok: true, text: `"${p.name}" is on your calendar and shared with ${p.partner.name}.` });
      refresh();
    },
    onError: (e) => setNote({ ok: false, text: errText(e) }),
  });
  const reject = useMutation({
    mutationFn: ({ id, reason }: { id: string; reason: string | null }) => partnersApi.reject(guildId, id, reason),
    onSuccess: (p) => {
      setNote({ ok: true, text: `"${p.name}" declined. ${p.partner.name} is told.` });
      refresh();
    },
    onError: (e) => setNote({ ok: false, text: errText(e) }),
  });
  return (
    <Card>
      <CardHeader className="pb-2">
        <CardTitle className="text-base">Proposed events</CardTitle>
      </CardHeader>
      <CardContent className="space-y-3">
        {proposals.map((p) => (
          <div key={p.id} className="space-y-1 rounded-md border border-border/60 p-3">
            <p className="text-sm font-medium">
              {p.name} <span className="font-mono text-xs text-muted-foreground">from {p.partner.tag}</span>
            </p>
            <p className="text-xs text-muted-foreground">
              {when(p.startTime)}
              {p.endTime ? ` to ${when(p.endTime)}` : ''}
              {p.musterPoint ? ` · ${p.musterPoint}` : ''}
            </p>
            {p.roles.length > 0 && <p className="text-xs">{p.roles.map((r) => `${r.name} ×${r.count}`).join(', ')}</p>}
            {p.description && <p className="whitespace-pre-wrap text-xs">{p.description}</p>}
            {p.note && <p className="text-xs italic text-muted-foreground">“{p.note}”</p>}
            <div className="flex gap-2 pt-1">
              <Button
                size="sm"
                disabled={approve.isPending || reject.isPending}
                onClick={() => {
                  if (confirm(`Add "${p.name}" to your calendar and share it with ${p.partner.name}?`))
                    approve.mutate(p.id);
                }}
              >
                Approve
              </Button>
              <Button
                size="sm"
                variant="outline"
                disabled={approve.isPending || reject.isPending}
                onClick={() => {
                  const reason = prompt('Decline it? You can give a reason (optional):');
                  if (reason !== null) reject.mutate({ id: p.id, reason: reason.trim() || null });
                }}
              >
                Decline
              </Button>
            </div>
          </div>
        ))}
        <p className="text-xs text-muted-foreground">
          Approving makes the event in this server as you, posted like any new event; edit it afterwards as usual.
        </p>
      </CardContent>
    </Card>
  );
}
