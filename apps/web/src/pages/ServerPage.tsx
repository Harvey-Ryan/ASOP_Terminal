import { useState, useEffect, useRef } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { useQuery, useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import {
  CalendarDays,
  Plus,
  StopCircle,
  ExternalLink,
  Package,
  ChevronsRight,
  X,
  Pencil,
  Trash2,
  Upload,
  Check,
  RotateCcw,
  PlayCircle,
  Mic,
  Swords,
  Gavel,
  LockOpen,
  CheckCircle2,
  ClipboardList,
  LayoutTemplate,
} from 'lucide-react';
import { imagesApi } from '@/api/images';
import { EventCreateForm } from './events/EventCreateForm';
import { useAuth } from '@/hooks/useAuth';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { eventTemplatesApi } from '@/api/eventTemplates';
import { eventsApi } from '@/api/events';
import { alliesApi } from '@/api/allies';
import { applyShade, loadShade, saveShade } from '@/lib/shade';
import { lootApi } from '@/api/loot';
import { auctionsApi } from '@/api/auctions';
import { settingsApi } from '@/api/settings';
import { EventPartnersRow } from '@/components/partners/EventPartnersRow';
import { canManageGuild, eventNotStarted, serverHeadcount, serverTagOf } from '@dem/shared';
import type { EventDto, EventRole, CreateEventBody, EventTemplateDto, MyPickDto, RsvpDto } from '@dem/shared';
import { resolveUsername } from '@/lib/displayName';
import { SetupChecklist } from '@/components/SetupChecklist';
import { AfterActionSection } from '@/components/AfterAction';
import { useDkpLabel } from '@/hooks/useDkpLabel';
import type { RecentLootEvent } from '@/api/loot';
import { useLiveQueries, LIVE_SAFETY_MS } from '@/lib/live';

const API_BASE = import.meta.env.VITE_API_URL ?? '';

function ensureRoleIds(roles: EventRole[]): EventRole[] {
  return roles.map((r) => (r.id ? r : { ...r, id: crypto.randomUUID() }));
}

const RECUR_LABELS: Record<string, string> = {
  DAILY: 'Daily',
  WEEKLY: 'Weekly',
  BIWEEKLY: 'Every 2 weeks',
  MONTHLY: 'Monthly',
};

const METHOD_LABELS: Record<string, string> = {
  RANDOM_ROLL: 'Random Roll',
  DKP: 'DKP Bid',
  SNAKE_DRAFT: 'Snake Draft',
  COMMODITY_DRAFT: 'Commodity Draft',
};

const STATUS_BADGE: Record<string, string> = {
  PENDING: 'bg-black text-yellow-400',
  ACTIVE: 'bg-black text-green-400',
  ENDED: 'bg-red-500/15 text-red-500',
  COMPLETED: 'bg-muted text-muted-foreground',
  CANCELLED: 'bg-muted text-muted-foreground line-through',
};

type Tab = 'upcoming' | 'completed' | 'pending';
type View = 'table' | 'create' | 'detail' | 'edit';

// The Event Manager's chunky gold scrollbar (Chrome/Edge/Safari), shared by its panels.
const panelScrollCls =
  '[&::-webkit-scrollbar]:w-4 [&::-webkit-scrollbar-track]:bg-transparent [&::-webkit-scrollbar-track]:[border-left:2px_solid_black] [&::-webkit-scrollbar-thumb]:bg-primary [&::-webkit-scrollbar-thumb]:rounded-full [&::-webkit-scrollbar-thumb]:min-h-[16px] [&::-webkit-scrollbar-thumb]:max-h-[16px] [&::-webkit-scrollbar-thumb]:border-2 [&::-webkit-scrollbar-thumb]:border-transparent [&::-webkit-scrollbar-thumb]:[background-clip:padding-box] [&::-webkit-scrollbar-thumb]:[box-shadow:3px_0_8px_2px_rgba(0,0,0,0.9),0_2px_6px_2px_rgba(0,0,0,0.8)]';
const rowCls =
  'flex flex-col sm:flex-row sm:items-start gap-1 sm:gap-4 bg-primary text-primary-foreground px-5 py-3 border-b border-background/40';
const labelCls =
  'sm:w-36 shrink-0 font-condensed text-sm sm:text-base font-extrabold uppercase tracking-widest text-primary-foreground/90 sm:pt-1';
const inputCls =
  'w-full rounded-md bg-primary text-primary-foreground placeholder:text-primary-foreground/50 px-3 py-2 text-lg border-2 border-primary-foreground/20 focus:outline-none focus:ring-2 focus:ring-primary-foreground/40';
const timeInputCls =
  'w-36 shrink-0 rounded-md bg-primary text-primary-foreground placeholder:text-primary-foreground/50 px-3 py-2 text-lg border-2 border-primary-foreground/20 focus:outline-none focus:ring-2 focus:ring-primary-foreground/40';
const btnCls =
  'gap-1 bg-primary text-primary-foreground border-2 border-primary-foreground hover:bg-accent hover:text-accent-foreground';

// ── Event edit inline view ────────────────────────────────────────────────────

function EventEditView({
  event,
  guildId,
  onDone,
  onCancel,
}: {
  event: EventDto;
  guildId: string;
  onDone: () => void;
  onCancel: () => void;
}) {
  const queryClient = useQueryClient();
  const { user: currentUser } = useAuth();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const roleInputRefs = useRef<(HTMLInputElement | null)[]>([]);
  const vcInputRefs = useRef<(HTMLInputElement | null)[]>([]);

  const initStart = new Date(event.startTime);
  const pad = (n: number) => String(n).padStart(2, '0');

  const [name, setName] = useState(event.name);
  const [description, setDescription] = useState(event.description ?? '');
  const [musterPoint, setMusterPoint] = useState(event.musterPoint ?? '');
  const [startDate, setStartDate] = useState(
    `${initStart.getFullYear()}-${pad(initStart.getMonth() + 1)}-${pad(initStart.getDate())}`,
  );
  const [startTime, setStartTime] = useState(`${pad(initStart.getHours())}:${pad(initStart.getMinutes())}`);
  const [duration, setDuration] = useState(() => {
    if (!event.endTime) return '0';
    const mins = Math.round((new Date(event.endTime).getTime() - initStart.getTime()) / 60_000);
    return [30, 60, 90, 120, 180, 240, 360].includes(mins) ? String(mins) : '0';
  });
  const [roles, setRoles] = useState<EventRole[]>(() => ensureRoleIds(event.roles ?? []));
  const [vcNames, setVcNames] = useState<string[]>(event.vcNames ?? []);
  const [briefingChannel, setBriefingChannel] = useState(event.briefingChannel ?? false);
  const [vcPtt, setVcPtt] = useState(event.vcPtt ?? false);
  const [selectedImageUrl, setSelectedImageUrl] = useState<string | null>(event.imageUrl ?? null);
  const [formError, setFormError] = useState<string | null>(null);
  const [draggingUserId, setDraggingUserId] = useState<string | null>(null);
  const [dragOverBucket, setDragOverBucket] = useState<string | null>(null);

  const eventQuery = useQuery({
    queryKey: ['events', guildId, event.id],
    queryFn: () => eventsApi.get(guildId, event.id),
    initialData: event,
  });
  const ev = eventQuery.data ?? event;

  const { data: imageLibrary = [] } = useQuery({
    queryKey: ['images', guildId],
    queryFn: () => imagesApi.list(guildId),
  });

  const uploadMutation = useMutation({
    mutationFn: (file: File) => imagesApi.upload(guildId, file),
    onSuccess: (img) => setSelectedImageUrl(img.url),
    onError: (err: Error) => setFormError(`Image upload failed: ${err.message}`),
  });

  function invalidate() {
    queryClient.invalidateQueries({ queryKey: ['events', guildId, event.id] });
    queryClient.invalidateQueries({ queryKey: ['events', guildId, 'upcoming'] });
  }

  const updateMutation = useMutation({
    mutationFn: (body: Partial<CreateEventBody>) => eventsApi.update(guildId, event.id, body),
    onSuccess: () => {
      invalidate();
      onDone();
    },
    onError: (err: Error) => setFormError(err.message),
  });

  const reassignMutation = useMutation({
    mutationFn: ({ userId, role, tentative }: { userId: string; role: string | null; tentative: boolean }) =>
      eventsApi.reassignRsvp(guildId, event.id, userId, role, tentative),
    onSuccess: invalidate,
  });

  /** A role key, null for Unassigned, or '__maybe' (v1.17.0). */
  function handleDrop(target: string | null) {
    if (draggingUserId) {
      const r = ev.rsvps.find((x) => x.userId === draggingUserId);
      const current = r?.tentative ? '__maybe' : (r?.role ?? null);
      if (current !== target) {
        reassignMutation.mutate({
          userId: draggingUserId,
          role: target === '__maybe' ? null : target,
          tentative: target === '__maybe',
        });
      }
    }
    setDraggingUserId(null);
    setDragOverBucket(null);
  }

  function addRoleAndFocus() {
    setRoles((prev) => {
      const next = [...prev, { id: crypto.randomUUID(), name: '', count: 1 }];
      setTimeout(() => roleInputRefs.current[next.length - 1]?.focus(), 0);
      return next;
    });
  }

  function addVcAndFocus() {
    setVcNames((prev) => {
      const next = [...prev, ''];
      setTimeout(() => vcInputRefs.current[next.length - 1]?.focus(), 0);
      return next;
    });
  }

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setFormError(null);
    if (!startDate || !startTime) {
      setFormError('Start date and time are required.');
      return;
    }
    const startIso = new Date(`${startDate}T${startTime}:00`);
    if (isNaN(startIso.getTime())) {
      setFormError('Invalid start date or time.');
      return;
    }
    const durationMins = parseInt(duration) || 0;
    const endIso = durationMins > 0 ? new Date(startIso.getTime() + durationMins * 60_000) : undefined;
    updateMutation.mutate({
      name,
      description: description || undefined,
      musterPoint: musterPoint || undefined,
      startTime: startIso.toISOString(),
      // Times are entered in the editor's time zone; a repeating series follows it from here on.
      ...(event.recurType ? { recurTimezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC' } : {}),
      endTime: endIso ? endIso.toISOString() : null,
      roles: roles.filter((r) => r.name.trim()),
      vcNames: vcNames.filter(Boolean),
      briefingChannel,
      vcPtt,
      imageUrl: selectedImageUrl ?? undefined,
    });
  }

  const rosterBuckets = [
    ...roles
      .filter((r) => r.name.trim())
      .map((role) => ({
        key: role.id ?? role.name,
        label: role.name,
        count: role.count as number | null,
        members: ev.rsvps.filter((r) => r.role === (role.id ?? role.name)),
      })),
    { key: '__unassigned', label: 'Unassigned', count: null, members: ev.rsvps.filter((r) => !r.role && !r.tentative) },
    { key: '__maybe', label: 'Maybe', count: null, members: ev.rsvps.filter((r) => r.tentative) },
  ];

  return (
    <form onSubmit={handleSubmit}>
      {formError && (
        <div className="px-5 py-3 text-sm text-destructive bg-destructive/10 border-b border-background/40">
          {formError}
        </div>
      )}

      <div className={rowCls}>
        <span className={labelCls}>Event Name *</span>
        <div className="flex-1">
          <input className={inputCls} value={name} required onChange={(e) => setName(e.target.value)} />
        </div>
      </div>

      <div className={rowCls}>
        <span className={labelCls}>Description</span>
        <div className="flex-1">
          <textarea
            className={`${inputCls} resize-none`}
            rows={3}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
          />
        </div>
      </div>

      <div className={rowCls}>
        <span className={labelCls}>Location</span>
        <div className="flex-1">
          <input
            className={inputCls}
            value={musterPoint}
            placeholder="Main Gate, Zone 7, etc."
            onChange={(e) => setMusterPoint(e.target.value)}
          />
        </div>
      </div>

      <div className={rowCls}>
        <span className={labelCls}>Start *</span>
        <div className="flex flex-1 gap-2">
          <input
            type="date"
            className={inputCls}
            value={startDate}
            required
            onChange={(e) => setStartDate(e.target.value)}
          />
          <input
            type="time"
            className={timeInputCls}
            value={startTime}
            required
            onChange={(e) => setStartTime(e.target.value)}
          />
          <select
            className="w-32 shrink-0 rounded-md bg-primary text-primary-foreground px-2 py-2 text-lg border-2 border-primary-foreground/20 focus:outline-none focus:ring-2 focus:ring-primary-foreground/40"
            value={duration}
            onChange={(e) => setDuration(e.target.value)}
          >
            <option value="30">30 min</option>
            <option value="60">1 hr</option>
            <option value="90">1.5 hr</option>
            <option value="120">2 hr</option>
            <option value="180">3 hr</option>
            <option value="240">4 hr</option>
            <option value="360">6 hr</option>
            <option value="0">No end</option>
          </select>
        </div>
      </div>

      <div className={rowCls}>
        <span className={labelCls}>Roles</span>
        <div className="flex-1 space-y-2">
          {(() => {
            const shareOptions: { guildId: string; label: string }[] = (ev.shares ?? [])
              .filter((s) => s.status === 'ACCEPTED')
              .map((s) => ({ guildId: s.guildDiscordId, label: s.guildName }));
            const guildOptions = shareOptions.length > 0 ? shareOptions : undefined;
            return roles.map((role, i) => (
              <div key={i} className="flex gap-2 items-center">
                <input
                  ref={(el) => {
                    roleInputRefs.current[i] = el;
                  }}
                  className={inputCls}
                  placeholder="Role name (e.g. Tank)"
                  value={role.name}
                  onChange={(e) => setRoles((p) => p.map((x, idx) => (idx === i ? { ...x, name: e.target.value } : x)))}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      addRoleAndFocus();
                    }
                  }}
                />
                <input
                  type="number"
                  min={1}
                  max={99}
                  className="w-20 shrink-0 rounded-md bg-primary text-primary-foreground px-3 py-2 text-lg border-2 border-primary-foreground/20 focus:outline-none focus:ring-2 focus:ring-primary-foreground/40"
                  value={role.count}
                  onChange={(e) =>
                    setRoles((p) =>
                      p.map((x, idx) => (idx === i ? { ...x, count: Math.max(1, parseInt(e.target.value) || 1) } : x)),
                    )
                  }
                />
                {guildOptions && (
                  <select
                    className="w-36 shrink-0 rounded-md bg-primary text-primary-foreground px-2 py-2 text-sm border-2 border-primary-foreground/20 focus:outline-none focus:ring-2 focus:ring-primary-foreground/40"
                    value={role.guildId ?? ''}
                    onChange={(e) =>
                      setRoles((p) => p.map((x, idx) => (idx === i ? { ...x, guildId: e.target.value || null } : x)))
                    }
                  >
                    <option value="">All Guilds</option>
                    {guildOptions.map((g) => (
                      <option key={g.guildId} value={g.guildId}>
                        {g.label}
                      </option>
                    ))}
                  </select>
                )}
                <button
                  type="button"
                  onClick={() => setRoles((p) => p.filter((_, idx) => idx !== i))}
                  className="text-primary-foreground/60 hover:text-destructive transition-colors"
                >
                  <Trash2 className="h-4 w-4" />
                </button>
              </div>
            ));
          })()}
          <Button type="button" variant="outline" size="sm" className={btnCls} onClick={addRoleAndFocus}>
            <Plus className="h-3.5 w-3.5" />
            Add Role
          </Button>
        </div>
      </div>

      <div className={rowCls}>
        <span className={labelCls}>
          Voice Channels
          <span className="block text-[10px] opacity-50 normal-case tracking-normal mt-0.5">30 min before start</span>
        </span>
        <div className="flex-1 space-y-2">
          {vcNames.map((vc, i) => (
            <div key={i} className="flex gap-2 items-center">
              <input
                ref={(el) => {
                  vcInputRefs.current[i] = el;
                }}
                className={inputCls}
                placeholder="VC name (e.g. Squad Alpha)"
                value={vc}
                onChange={(e) => setVcNames((p) => p.map((x, idx) => (idx === i ? e.target.value : x)))}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    addVcAndFocus();
                  }
                }}
              />
              <button
                type="button"
                onClick={() => setVcNames((p) => p.filter((_, idx) => idx !== i))}
                className="text-primary-foreground/60 hover:text-destructive transition-colors"
              >
                <Trash2 className="h-4 w-4" />
              </button>
            </div>
          ))}
          <Button type="button" variant="outline" size="sm" className={btnCls} onClick={addVcAndFocus}>
            <Plus className="h-3.5 w-3.5" />
            Add VC
          </Button>
          <label className="flex items-center gap-3 cursor-pointer pt-1">
            <button
              type="button"
              role="switch"
              aria-checked={vcPtt}
              onClick={() => setVcPtt((v) => !v)}
              className={`relative inline-flex h-5 w-9 shrink-0 rounded-full border-2 border-transparent transition-colors focus:outline-none focus:ring-2 focus:ring-primary-foreground/40 ${
                vcPtt ? 'bg-primary-foreground' : 'bg-primary-foreground/20'
              }`}
            >
              <span
                className={`pointer-events-none inline-block h-4 w-4 rounded-full bg-primary shadow-sm transition-transform ${
                  vcPtt ? 'translate-x-4' : 'translate-x-0'
                }`}
              />
            </button>
            <span className="text-sm text-primary-foreground/90">
              Push-to-Talk
              <span className="block text-[11px] text-primary-foreground/50">
                Members need push-to-talk in this event's channels
              </span>
            </span>
          </label>
          <label className="flex items-center gap-3 cursor-pointer pt-1">
            <button
              type="button"
              role="switch"
              aria-checked={briefingChannel}
              onClick={() => setBriefingChannel((v) => !v)}
              className={`relative inline-flex h-5 w-9 shrink-0 rounded-full border-2 border-transparent transition-colors focus:outline-none focus:ring-2 focus:ring-primary-foreground/40 ${
                briefingChannel ? 'bg-primary-foreground' : 'bg-primary-foreground/20'
              }`}
            >
              <span
                className={`pointer-events-none inline-block h-4 w-4 rounded-full bg-primary shadow-sm transition-transform ${
                  briefingChannel ? 'translate-x-4' : 'translate-x-0'
                }`}
              />
            </button>
            <span className="text-sm text-primary-foreground/90">
              Briefing Channel
              <span className="block text-[11px] text-primary-foreground/50">
                PTT-only VC created alongside regular channels
              </span>
            </span>
          </label>
        </div>
      </div>

      <div className={rowCls}>
        <span className={labelCls}>Event Image</span>
        <div className="flex-1 space-y-2">
          <div className="flex items-center gap-3">
            <Button
              type="button"
              variant="outline"
              size="sm"
              className={btnCls}
              onClick={() => fileInputRef.current?.click()}
              disabled={uploadMutation.isPending}
            >
              <Upload className="h-3.5 w-3.5" />
              {uploadMutation.isPending ? 'Uploading…' : 'Upload Image'}
            </Button>
            {selectedImageUrl && (
              <span className="text-xs text-primary-foreground/70 flex items-center gap-1">
                <Check className="h-3.5 w-3.5" /> Image selected
              </span>
            )}
            <input
              ref={fileInputRef}
              type="file"
              accept="image/*"
              className="hidden"
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) uploadMutation.mutate(f);
              }}
            />
          </div>
          {selectedImageUrl && (
            <img
              src={`${API_BASE}${selectedImageUrl}`}
              alt="Selected"
              className="h-32 w-auto rounded-md border border-background/40 object-cover"
            />
          )}
          {imageLibrary.length > 0 && (
            <div className="space-y-1.5">
              <p className="text-xs text-primary-foreground/60">Or select from library:</p>
              <div className="grid grid-cols-4 gap-2">
                {imageLibrary.map((img) => (
                  <button
                    key={img.id}
                    type="button"
                    onClick={() => setSelectedImageUrl(img.url)}
                    className={`relative rounded-md overflow-hidden border-2 transition-colors ${selectedImageUrl === img.url ? 'border-primary-foreground' : 'border-transparent hover:border-background/60'}`}
                  >
                    <img src={`${API_BASE}${img.url}`} alt={img.filename} className="h-20 w-full object-cover" />
                    {selectedImageUrl === img.url && (
                      <div className="absolute inset-0 bg-background/30 flex items-center justify-center">
                        <Check className="h-5 w-5 text-primary-foreground" />
                      </div>
                    )}
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Roster drag-and-drop */}
      {ev.rsvps.length > 0 && (
        <div className={rowCls}>
          <span className={labelCls}>Roster</span>
          <div className="flex-1 space-y-2">
            {rosterBuckets.map((bucket) => (
              <div
                key={bucket.key}
                onDragOver={(e) => {
                  e.preventDefault();
                  setDragOverBucket(bucket.key);
                }}
                onDragLeave={(e) => {
                  if (!e.currentTarget.contains(e.relatedTarget as Node)) setDragOverBucket(null);
                }}
                onDrop={(e) => {
                  e.preventDefault();
                  handleDrop(bucket.key === '__unassigned' ? null : bucket.key);
                }}
                className={`rounded border p-2 min-h-[40px] transition-colors ${dragOverBucket === bucket.key ? 'border-primary-foreground bg-primary-foreground/10' : 'border-primary-foreground/30'}`}
              >
                <p className="text-sm font-bold uppercase tracking-widest opacity-60 mb-1.5">
                  {bucket.label}
                  {bucket.count !== null
                    ? ` (${bucket.members.length}/${bucket.count})`
                    : ` (${bucket.members.length})`}
                </p>
                <div className="flex flex-wrap gap-1.5">
                  {bucket.members.map((member) => (
                    <div
                      key={member.userId}
                      draggable
                      onDragStart={(e) => {
                        setDraggingUserId(member.userId);
                        e.dataTransfer.setData('text/plain', member.userId);
                        e.dataTransfer.effectAllowed = 'move';
                      }}
                      onDragEnd={() => {
                        setDraggingUserId(null);
                        setDragOverBucket(null);
                      }}
                      className={`px-3 py-1 text-base rounded bg-primary-foreground text-primary cursor-grab active:cursor-grabbing select-none transition-opacity ${draggingUserId === member.userId ? 'opacity-40' : ''}`}
                    >
                      {resolveUsername(member.userId, member.username, currentUser?.id)}
                    </div>
                  ))}
                  {bucket.members.length === 0 && <span className="text-xs opacity-40 italic">Drop here</span>}
                </div>
              </div>
            ))}
            <p className="text-[10px] opacity-40 italic">Drag members between buckets to reassign roles.</p>
          </div>
        </div>
      )}

      <div className="flex justify-end gap-2 bg-primary px-5 py-4">
        <Button type="button" size="sm" className={btnCls} onClick={onCancel}>
          Cancel
        </Button>
        <Button
          type="submit"
          size="sm"
          className={btnCls}
          disabled={updateMutation.isPending || uploadMutation.isPending}
        >
          {updateMutation.isPending ? 'Saving…' : 'Save Changes'}
        </Button>
      </div>
    </form>
  );
}

// ── Event detail inline view ──────────────────────────────────────────────────

function EventDetailView({
  event,
  guildId,
  isManager,
  canAnswerShares,
  userId,
  onEdit,
  onRepeat,
  onClose,
}: {
  event: EventDto;
  guildId: string;
  isManager: boolean;
  /** Manages this Discord server: answers, and leaves, events allies share with it. */
  canAnswerShares: boolean;
  userId?: string;
  onEdit: () => void;
  onRepeat: () => void;
  /** After this server left the event: it isn't visible here any more. */
  onClose: () => void;
}) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const dkpLabel = useDkpLabel(guildId);
  const [sharePickerOpen, setSharePickerOpen] = useState(false);
  const [selectedGuildId, setSelectedGuildId] = useState('');
  // "Save as template" (v1.41.0): the event's details and briefing become a template.
  const [templateName, setTemplateName] = useState<string | null>(null);
  const saveTemplate = useMutation({
    mutationFn: (name: string) => eventTemplatesApi.create(guildId, { fromEventId: event.id, name }),
    onSuccess: () => {
      setTemplateName(null);
      queryClient.invalidateQueries({ queryKey: ['event-templates', guildId] });
      queryClient.invalidateQueries({ queryKey: ['event-templates-all', guildId] });
    },
  });

  const eventQuery = useQuery({
    queryKey: ['events', guildId, event.id],
    queryFn: () => eventsApi.get(guildId, event.id),
    initialData: event,
  });
  const ev = eventQuery.data ?? event;

  function invalidateEvent() {
    queryClient.invalidateQueries({ queryKey: ['events', guildId, event.id] });
    queryClient.invalidateQueries({ queryKey: ['events', guildId, 'upcoming'] });
  }

  const rsvpMutation = useMutation({
    mutationFn: (role: string | null) => eventsApi.rsvp(guildId, event.id, role),
    onSuccess: invalidateEvent,
  });

  const maybeMutation = useMutation({
    mutationFn: () => eventsApi.rsvp(guildId, event.id, null, true),
    onSuccess: invalidateEvent,
  });

  const removeRsvpMutation = useMutation({
    mutationFn: () => eventsApi.removeRsvp(guildId, event.id),
    onSuccess: invalidateEvent,
  });

  const waitlistMutation = useMutation({
    mutationFn: (role: string | null) => eventsApi.waitlist(guildId, event.id, role),
    onSuccess: invalidateEvent,
  });

  const startMutation = useMutation({
    mutationFn: () => eventsApi.start(guildId, event.id),
    onSuccess: invalidateEvent,
  });

  const createVcsMutation = useMutation({
    mutationFn: () => eventsApi.createVcs(guildId, event.id),
    onSuccess: invalidateEvent,
  });

  // Push-to-talk in the event's voice channels, also while it runs (v1.84.0).
  const pttMutation = useMutation({
    mutationFn: (vcPtt: boolean) => eventsApi.update(guildId, event.id, { vcPtt }),
    onSuccess: (updated) => {
      queryClient.setQueryData(['events', guildId, event.id], updated);
      invalidateEvent();
    },
  });

  const endMutation = useMutation({
    mutationFn: () => eventsApi.end(guildId, event.id),
    onSuccess: () => {
      invalidateEvent();
      navigate(`/dashboard/servers/${guildId}/events/${event.id}/audit`);
    },
  });

  const stopRepeatMutation = useMutation({
    mutationFn: () => eventsApi.stopRecurrence(guildId, event.id),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['events', guildId, event.id] });
      queryClient.invalidateQueries({ queryKey: ['events', guildId, 'upcoming'] });
      queryClient.invalidateQueries({ queryKey: ['events', guildId, 'completed'] });
    },
  });

  const reopenMutation = useMutation({
    mutationFn: () => eventsApi.reopen(guildId, event.id),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['events', guildId, event.id] });
      queryClient.invalidateQueries({ queryKey: ['events', guildId, 'upcoming'] });
      queryClient.invalidateQueries({ queryKey: ['events', guildId, 'completed'] });
      queryClient.invalidateQueries({ queryKey: ['loot', guildId, event.id] });
      queryClient.invalidateQueries({ queryKey: ['loot-sessions', guildId] });
    },
  });

  const lootQuery = useQuery({
    queryKey: ['loot', guildId, event.id],
    queryFn: () => lootApi.getSession(guildId, event.id),
    enabled: ev.status === 'COMPLETED' || ev.status === 'ENDED' || ev.status === 'ACTIVE',
  });
  const lootSession = lootQuery.data ?? null;

  // Read by refetchInterval, which runs before useLiveQueries below.
  const lootLiveRef = useRef(false);
  const myPicksQuery = useQuery({
    queryKey: ['loot', 'my-picks'],
    queryFn: () => lootApi.getMyPicks(),
    staleTime: 15_000,
    refetchInterval: () => (lootLiveRef.current ? LIVE_SAFETY_MS : 15_000),
  });
  const myDraftPick: MyPickDto | undefined = myPicksQuery.data?.find((p) => p.eventId === event.id);
  // This event's loot starting, and picks in its draft, as they happen (v1.30.0).
  lootLiveRef.current = useLiveQueries(
    [`loot-event:${event.id}`, myDraftPick && `loot:${myDraftPick.sessionId}`],
    [
      ['loot', guildId, event.id],
      ['loot', 'my-picks'],
    ],
  );

  // Allies you can share this event with (v1.11.0: allies only).
  const { data: shareable } = useQuery({
    queryKey: ['allies', guildId, 'shareable'],
    queryFn: () => alliesApi.shareable(guildId),
    staleTime: 60_000,
    enabled: isManager && ev.guildId === guildId,
    retry: false,
  });
  const [shareError, setShareError] = useState<string | null>(null);

  function invalidateShares() {
    queryClient.invalidateQueries({ queryKey: ['events', guildId, event.id] });
    queryClient.invalidateQueries({ queryKey: ['events', guildId, 'upcoming'] });
  }

  const inviteGuildMutation = useMutation({
    mutationFn: (targetDiscordGuildId: string) => eventsApi.inviteGuildDirect(guildId, event.id, targetDiscordGuildId),
    onSuccess: () => {
      invalidateShares();
      setSharePickerOpen(false);
      setSelectedGuildId('');
      setShareError(null);
    },
    onError: (err: Error) => setShareError(err.message),
  });

  const cancelShareMutation = useMutation({
    mutationFn: (shareId: string) => eventsApi.cancelShare(guildId, event.id, shareId),
    onSuccess: () => {
      setShareError(null);
      invalidateShares();
    },
    onError: (err: Error) => setShareError(err.message),
  });

  // This server leaves an event an ally shared with it (v1.71.0).
  const [leaveError, setLeaveError] = useState<string | null>(null);
  const leaveShareMutation = useMutation({
    mutationFn: () => eventsApi.leaveShare(guildId, event.id),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['events', guildId] });
      onClose();
    },
    onError: (err: Error) => setLeaveError(err.message),
  });

  const reinviteMutation = useMutation({
    mutationFn: (shareId: string) => eventsApi.reinviteShare(guildId, event.id, shareId),
    onSuccess: invalidateShares,
  });

  const roles: EventRole[] = ev.roles ?? [];
  const start = new Date(ev.startTime);
  const end = ev.endTime ? new Date(ev.endTime) : null;
  const dateStr = start.toLocaleDateString('en', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });
  const timeStr = start.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  const endTimeStr = end ? end.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' }) : null;
  const canEnd = ev.status !== 'ENDED' && ev.status !== 'COMPLETED' && ev.status !== 'CANCELLED';
  const canRsvp = ev.status === 'PENDING' || ev.status === 'ACTIVE';
  // Shared events are read-only for non-host guilds; only the host guild can manage.
  const isHostGuild = ev.guildId === guildId;
  const canManage = isManager && isHostGuild;
  // Removing an ally or leaving only before the start (v1.71.0; shareEndDecision).
  const sharesCanEnd = eventNotStarted(ev, new Date());
  const signUpsFrom = (discordGuildId: string) => ev.rsvps.filter((r) => r.guildId === discordGuildId).length;
  const userRsvp = userId ? ev.rsvps.find((r) => r.userId === userId) : undefined;
  const unassigned = ev.rsvps?.filter((r) => !r.role && !r.tentative) ?? [];
  const maybes = ev.rsvps?.filter((r) => r.tentative) ?? [];
  // Joint ops (v1.20.0): on a shared event, everyone's server tag and a headcount per server.
  const serverTag = (r: RsvpDto) => (ev.serverTags ? serverTagOf(r, ev.guildId, ev.serverTags) : undefined);
  const byServer = ev.serverTags ? serverHeadcount(ev.rsvps, ev.guildId, ev.serverTags) : [];
  const isMutating =
    rsvpMutation.isPending || removeRsvpMutation.isPending || waitlistMutation.isPending || maybeMutation.isPending;
  const waitlist = ev.waitlist ?? [];
  const myWait = userId ? waitlist.find((w) => w.userId === userId) : undefined;

  return (
    <div>
      {/* Draft pick notification */}
      {myDraftPick && (
        <div
          className={`flex items-center justify-between rounded-lg border px-3 py-2.5 mb-3 gap-3 ${
            myDraftPick.isMyTurn ? 'border-amber-500/40 bg-amber-500/10' : 'border-border bg-muted/40'
          }`}
        >
          <div className="flex items-center gap-2 min-w-0">
            <Swords
              className={`h-4 w-4 shrink-0 ${myDraftPick.isMyTurn ? 'text-amber-500' : 'text-muted-foreground'}`}
            />
            <span
              className={`text-sm font-medium truncate ${myDraftPick.isMyTurn ? 'text-amber-600 dark:text-amber-400' : 'text-muted-foreground'}`}
            >
              {myDraftPick.isMyTurn
                ? "It's your turn to pick!"
                : myDraftPick.method === 'SNAKE_DRAFT'
                  ? 'Snake draft in progress'
                  : 'Loot session in progress'}
              {myDraftPick.itemCount > 0 &&
                ` · ${myDraftPick.itemCount} item${myDraftPick.itemCount !== 1 ? 's' : ''} left`}
            </span>
          </div>
          <Button
            size="sm"
            variant={myDraftPick.isMyTurn ? 'default' : 'outline'}
            className={`shrink-0 h-7 text-xs ${myDraftPick.isMyTurn ? 'bg-amber-500 hover:bg-amber-600 text-white border-0' : ''}`}
            asChild
          >
            <Link to={`/dashboard/servers/${guildId}/events/${event.id}/loot`}>
              {myDraftPick.isMyTurn ? 'Pick Now' : 'View Loot'}
            </Link>
          </Button>
        </div>
      )}

      {/* Name + status */}
      <div className={rowCls}>
        <span className={labelCls}>Event</span>
        <div className="flex-1 flex items-center gap-2 flex-wrap pt-0.5">
          <span className="font-semibold text-xl">{ev.name}</span>
          {STATUS_BADGE[ev.status] && (
            <span className={`rounded-full px-2 py-0.5 text-base font-medium ${STATUS_BADGE[ev.status]}`}>
              {ev.status}
            </span>
          )}
          {!isHostGuild && (
            <span className="rounded-full px-2 py-0.5 text-sm font-bold uppercase tracking-wide bg-sky-500/20 text-sky-400">
              Shared
            </span>
          )}
          {ev.recurType && (
            <span className="text-base opacity-60">{ev.recurLabel ?? RECUR_LABELS[ev.recurType] ?? ev.recurType}</span>
          )}
        </div>
      </div>

      {/* When */}
      <div className={rowCls}>
        <span className={labelCls}>When</span>
        <div className="flex-1 text-lg">
          <p>{dateStr}</p>
          <p className="opacity-70 mt-0.5">
            {timeStr}
            {endTimeStr ? ` → ${endTimeStr}` : ''}
          </p>
        </div>
      </div>

      {/* Description */}
      {ev.description && (
        <div className={rowCls}>
          <span className={labelCls}>Description</span>
          <p className="flex-1 text-lg whitespace-pre-wrap">{ev.description}</p>
        </div>
      )}

      {/* Location */}
      {ev.musterPoint && (
        <div className={rowCls}>
          <span className={labelCls}>Location</span>
          <p className="flex-1 text-lg font-medium">{ev.musterPoint}</p>
        </div>
      )}

      {/* Image */}
      {ev.imageUrl && (
        <div className={rowCls}>
          <span className={labelCls}>Image</span>
          <img src={`${API_BASE}${ev.imageUrl}`} alt="Event" className="h-28 w-auto rounded-md object-cover" />
        </div>
      )}

      {/* Roles */}
      {roles.length > 0 && (
        <div className={rowCls}>
          <span className={labelCls}>Roles</span>
          <div className="flex-1 space-y-4">
            {roles.map((role) => {
              const roleKey = role.id ?? role.name;
              const members = ev.rsvps?.filter((r) => r.role === roleKey) ?? [];
              const isFull = members.length >= role.count;
              const isMyRole = userRsvp?.role === roleKey;
              const otherServer = !!role.guildId && role.guildId !== guildId; // a role for another server's members
              const waiting = waitlist.filter((w) => w.role === roleKey);
              const myPlace = myWait?.role === roleKey ? waiting.findIndex((w) => w.userId === userId) + 1 : 0;
              return (
                <div key={roleKey}>
                  <p className="text-base font-extrabold uppercase tracking-widest opacity-90">
                    {role.name} ({members.length}/{role.count})
                    {waiting.length > 0 && (
                      <span className="ml-2 text-sm font-medium normal-case tracking-normal opacity-60">
                        {waiting.length} waiting
                      </span>
                    )}
                  </p>
                  <div className="mt-0.5 space-y-0.5">
                    {members.length > 0 ? (
                      members.map((r) => (
                        <p key={r.userId} className="text-lg">
                          {resolveUsername(r.userId, r.username, userId)}
                          {serverTag(r) && <span className="ml-2 text-sm opacity-60">{serverTag(r)}</span>}
                        </p>
                      ))
                    ) : (
                      <span className="opacity-50 italic text-lg">None</span>
                    )}
                    {waiting.length > 0 && (
                      <p className="text-base opacity-60">
                        Waiting: {waiting.map((w) => resolveUsername(w.userId, w.username, userId)).join(', ')}
                      </p>
                    )}
                  </div>
                  {canRsvp && userId && (
                    <div className="mt-1.5 flex flex-wrap items-center gap-2">
                      {isMyRole ? (
                        <Button
                          size="sm"
                          disabled={isMutating}
                          className="h-8 px-3 text-base bg-primary text-primary-foreground border-2 border-primary-foreground hover:bg-accent hover:text-accent-foreground"
                          onClick={() => rsvpMutation.mutate(null)}
                        >
                          Unassign
                        </Button>
                      ) : isFull && !otherServer ? (
                        // A full role: wait in line for it, keeping your current spot (v1.14.0).
                        myPlace ? (
                          <>
                            <Button
                              size="sm"
                              disabled={isMutating}
                              className="h-8 px-3 text-base bg-primary text-primary-foreground border-2 border-primary-foreground hover:bg-accent hover:text-accent-foreground"
                              onClick={() => waitlistMutation.mutate(null)}
                            >
                              Leave waitlist
                            </Button>
                            <span className="text-base font-semibold">You're #{myPlace} in line</span>
                          </>
                        ) : (
                          <Button
                            size="sm"
                            disabled={isMutating}
                            className="h-8 px-3 text-base bg-primary text-primary-foreground border-2 border-primary-foreground hover:bg-accent hover:text-accent-foreground"
                            title="You keep your current spot until a slot opens; then you're moved in and DMed."
                            onClick={() => waitlistMutation.mutate(roleKey)}
                          >
                            Join waitlist
                          </Button>
                        )
                      ) : (
                        <Button
                          size="sm"
                          disabled={isMutating || otherServer}
                          className="h-8 px-3 text-base bg-primary text-primary-foreground border-2 border-primary-foreground hover:bg-accent hover:text-accent-foreground disabled:opacity-40"
                          onClick={() => rsvpMutation.mutate(roleKey)}
                        >
                          {otherServer ? 'Other server' : userRsvp && !userRsvp.tentative ? 'Switch Here' : 'Sign Up'}
                        </Button>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Unassigned */}
      <div className={rowCls}>
        <span className={labelCls}>Unassigned</span>
        <div className="flex-1">
          <div className="space-y-0.5">
            {unassigned.length > 0 ? (
              unassigned.map((r) => (
                <p key={r.userId} className="text-lg">
                  {resolveUsername(r.userId, r.username, userId)}
                  {serverTag(r) && <span className="ml-2 text-sm opacity-60">{serverTag(r)}</span>}
                </p>
              ))
            ) : (
              <span className="opacity-50 italic text-lg">None</span>
            )}
          </div>
          {canRsvp && userId && (
            <div className="mt-1.5">
              {userRsvp && !userRsvp.role && !userRsvp.tentative ? (
                <Button
                  size="sm"
                  disabled={isMutating}
                  className="h-8 px-3 text-base bg-primary text-primary-foreground border-2 border-primary-foreground hover:bg-accent hover:text-accent-foreground"
                  onClick={() => removeRsvpMutation.mutate()}
                >
                  Leave
                </Button>
              ) : !userRsvp || userRsvp.tentative ? (
                <Button
                  size="sm"
                  disabled={isMutating}
                  className="h-8 px-3 text-base bg-primary text-primary-foreground border-2 border-primary-foreground hover:bg-accent hover:text-accent-foreground"
                  onClick={() => rsvpMutation.mutate(null)}
                >
                  Join (No Role)
                </Button>
              ) : null}
            </div>
          )}
        </div>
      </div>

      {/* Maybe (v1.17.0): on the roster without a role, so it never takes a slot */}
      {(canRsvp || maybes.length > 0) && (
        <div className={rowCls}>
          <span className={labelCls}>Maybe</span>
          <div className="flex-1">
            <div className="space-y-0.5">
              {maybes.length > 0 ? (
                maybes.map((r) => (
                  <p key={r.userId} className="text-lg">
                    {resolveUsername(r.userId, r.username, userId)}
                    {serverTag(r) && <span className="ml-2 text-sm opacity-60">{serverTag(r)}</span>}
                  </p>
                ))
              ) : (
                <span className="opacity-50 italic text-lg">None</span>
              )}
            </div>
            {canRsvp && userId && (
              <div className="mt-1.5">
                <Button
                  size="sm"
                  disabled={isMutating}
                  className="h-8 px-3 text-base bg-primary text-primary-foreground border-2 border-primary-foreground hover:bg-accent hover:text-accent-foreground"
                  title={userRsvp?.tentative ? undefined : 'Show you might come, without taking a role'}
                  onClick={() => (userRsvp?.tentative ? removeRsvpMutation.mutate() : maybeMutation.mutate())}
                >
                  {userRsvp?.tentative ? 'Leave' : "I'm a maybe"}
                </Button>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Attending */}
      <div className={rowCls}>
        <span className={labelCls}>Attending</span>
        <div className="flex flex-1 flex-wrap items-baseline gap-x-4 gap-y-1">
          <p className="text-lg font-medium">
            {ev.rsvps.length - maybes.length}
            {maybes.length > 0 && <span className="font-normal opacity-70"> · {maybes.length} maybe</span>}
          </p>
          {byServer.length > 1 && (
            <p className="text-base opacity-80">{byServer.map((c) => `${c.tag} ${c.count}`).join(' · ')}</p>
          )}
          {userRsvp && canRsvp && (
            <Link
              to="/dashboard/settings/notifications"
              className="text-base underline underline-offset-2 opacity-70 hover:opacity-100"
            >
              Add your sign-ups to your calendar
            </Link>
          )}
        </div>
      </div>

      {/* After action (v1.19.0): once it's over */}
      {(ev.status === 'ENDED' || ev.status === 'COMPLETED') && (
        <div className={rowCls}>
          <span className={labelCls}>After Action</span>
          <AfterActionSection
            ev={ev}
            guildId={guildId}
            canEdit={canManage}
            userId={userId}
            onSaved={(updated) => {
              queryClient.setQueryData(['events', guildId, event.id], updated);
              invalidateEvent();
            }}
          />
        </div>
      )}

      {/* Loot (completed) */}
      {ev.status === 'COMPLETED' && (
        <>
          {ev.hadLoot !== null && (
            <div className={rowCls}>
              <span className={labelCls}>Loot</span>
              <p className="flex-1 text-lg font-medium">
                {ev.hadLoot ? 'Yes' : 'No loot'}
                {ev.lootNotes && <span className="opacity-70"> — {ev.lootNotes}</span>}
              </p>
            </div>
          )}

          {lootSession && (
            <div className={rowCls}>
              <span className={labelCls}>Loot System</span>
              <p className="flex-1 text-lg font-medium">
                {lootSession.method === 'DKP'
                  ? `${dkpLabel} Bid`
                  : (METHOD_LABELS[lootSession.method] ?? lootSession.method)}
              </p>
            </div>
          )}

          {lootSession && lootSession.items.length > 0 && (
            <div className={rowCls}>
              <span className={labelCls}>Items</span>
              <div className="flex-1 space-y-3">
                {lootSession.method === 'COMMODITY_DRAFT'
                  ? (() => {
                      // Group items by name for commodity draft display
                      const grouped = new Map<string, typeof lootSession.items>();
                      for (const item of [...lootSession.items].sort((a, b) => a.sortOrder - b.sortOrder)) {
                        const group = grouped.get(item.name) ?? [];
                        group.push(item);
                        grouped.set(item.name, group);
                      }
                      return Array.from(grouped.entries()).map(([name, items]) => (
                        <div key={name}>
                          <p className="text-base font-extrabold uppercase tracking-widest opacity-90">{name}</p>
                          <div className="mt-0.5 space-y-0.5">
                            {items.map((item) =>
                              item.assignments.length > 0 ? (
                                item.assignments.map((a) => (
                                  <p key={a.id} className="text-lg">
                                    {resolveUsername(a.userId, a.username, userId)}
                                    {/* Commodity picks are 1-based per commodity (was shown +1). */}
                                    {a.pickNumber != null && (
                                      <span className="opacity-60 ml-1.5">Pick #{a.pickNumber}</span>
                                    )}
                                  </p>
                                ))
                              ) : (
                                <p key={item.id} className="text-lg opacity-50 italic">
                                  Unassigned
                                </p>
                              ),
                            )}
                          </div>
                        </div>
                      ));
                    })()
                  : [...lootSession.items]
                      .sort((a, b) => a.sortOrder - b.sortOrder)
                      .map((item) => (
                        <div key={item.id}>
                          <p className="text-base font-extrabold uppercase tracking-widest opacity-90">
                            {item.name}
                            {item.quantity > 1 ? ` ×${item.quantity}` : ''}
                          </p>
                          {item.assignments.length > 0 ? (
                            <div className="mt-0.5 space-y-0.5">
                              {item.assignments.map((a) => (
                                <p key={a.id} className="text-lg">
                                  {resolveUsername(a.userId, a.username, userId)}
                                  {a.rollValue != null && <span className="opacity-60 ml-1.5">🎲 {a.rollValue}</span>}
                                  {a.dkpSpent != null && a.dkpSpent > 0 && (
                                    <span className="opacity-60 ml-1.5">
                                      {a.dkpSpent} {dkpLabel}
                                    </span>
                                  )}
                                  {a.pickNumber != null && (
                                    <span className="opacity-60 ml-1.5">Pick #{a.pickNumber}</span>
                                  )}
                                </p>
                              ))}
                            </div>
                          ) : (
                            <p className="text-lg opacity-50 italic mt-0.5">Unassigned</p>
                          )}
                        </div>
                      ))}
              </div>
            </div>
          )}
        </>
      )}

      {/* Audit link (ended) */}
      {ev.status === 'ENDED' && (
        <div className={rowCls}>
          <span className={labelCls}>Audit</span>
          <div className="flex-1">
            <p className="text-lg opacity-70 mb-2">Review attendance and record loot.</p>
            <Button
              asChild
              size="sm"
              className="gap-1 bg-primary text-primary-foreground border-2 border-primary-foreground hover:bg-accent hover:text-accent-foreground"
            >
              <Link to={`/dashboard/servers/${guildId}/events/${ev.id}/audit`}>
                <ExternalLink className="h-3.5 w-3.5" />
                Go to Audit
              </Link>
            </Button>
          </div>
        </div>
      )}

      {/* Shared with this server by an ally: its managers can leave before the start (v1.71.0) */}
      {!isHostGuild && canAnswerShares && ev.status !== 'COMPLETED' && ev.status !== 'CANCELLED' && (
        <div className={rowCls}>
          <span className={labelCls}>Shared By</span>
          <div className="flex-1 space-y-2">
            <div className="flex items-center gap-2 flex-wrap">
              <span className="text-lg font-medium">{ev.serverTags?.[ev.guildId] ?? 'An ally'}</span>
              {sharesCanEnd && (
                <button
                  onClick={() => {
                    const n = signUpsFrom(guildId);
                    const host = ev.serverTags?.[ev.guildId] ?? 'The host';
                    const signUps =
                      n === 0
                        ? 'Nobody has signed up from this server yet.'
                        : `${n} sign-up${n === 1 ? '' : 's'} made from this server will come off the roster, and each person gets a DM.`;
                    const repeats = ev.recurType ? ' It applies to the later repeats too.' : '';
                    setLeaveError(null);
                    if (
                      confirm(
                        `Leave "${ev.name}"?\n\n${signUps} The event is taken out of this server's Discord and ${host} is told.${repeats}\n\n${host} can invite this server again later.`,
                      )
                    )
                      leaveShareMutation.mutate();
                  }}
                  disabled={leaveShareMutation.isPending}
                  className="ml-auto px-2 py-0.5 rounded text-[11px] font-bold uppercase tracking-wide bg-primary-foreground/10 hover:bg-red-500/30 transition-colors disabled:opacity-50"
                >
                  {leaveShareMutation.isPending ? 'Leaving…' : 'Leave event'}
                </button>
              )}
            </div>
            {leaveError && <p className="text-sm text-red-400">{leaveError}</p>}
          </div>
        </div>
      )}

      {/* Shared With — host managers only */}
      {(canManage && ev.shares.length > 0) || (canManage && ev.status !== 'COMPLETED') ? (
        <div className={rowCls}>
          <span className={labelCls}>Shared With</span>
          <div className="flex-1 space-y-2">
            {ev.shares.length === 0 && !sharePickerOpen && <p className="text-lg opacity-50 italic">Not shared</p>}

            {/* Existing shares list */}
            {ev.shares.map((s) => {
              const statusColor =
                s.status === 'ACCEPTED'
                  ? 'text-green-400'
                  : s.status === 'DECLINED'
                    ? 'text-red-400'
                    : 'text-yellow-400';
              return (
                <div key={s.id} className="flex items-center gap-2 flex-wrap">
                  <span className="text-lg font-medium">{s.guildName}</span>
                  <span className={`text-[11px] font-bold uppercase tracking-wide ${statusColor}`}>{s.status}</span>
                  {s.autoAccepted && (
                    <span
                      className="text-[11px] opacity-50 uppercase tracking-wide"
                      title="This ally posts your events automatically"
                    >
                      Auto
                    </span>
                  )}
                  {ev.status !== 'COMPLETED' && (
                    <div className="flex gap-1 ml-auto">
                      {s.status === 'DECLINED' && (
                        <button
                          onClick={() => reinviteMutation.mutate(s.id)}
                          disabled={reinviteMutation.isPending}
                          className="px-2 py-0.5 rounded text-[11px] font-bold uppercase tracking-wide bg-primary-foreground/10 hover:bg-primary-foreground/20 transition-colors disabled:opacity-50"
                        >
                          Re-invite
                        </button>
                      )}
                      {s.status === 'PENDING' && (
                        <button
                          onClick={() => cancelShareMutation.mutate(s.id)}
                          disabled={cancelShareMutation.isPending}
                          className="px-2 py-0.5 rounded text-[11px] font-bold uppercase tracking-wide bg-primary-foreground/10 hover:bg-red-500/30 transition-colors disabled:opacity-50"
                        >
                          Cancel
                        </button>
                      )}
                      {s.status === 'ACCEPTED' && sharesCanEnd && (
                        <button
                          onClick={() => {
                            const n = signUpsFrom(s.guildDiscordId);
                            const signUps =
                              n === 0
                                ? 'Nobody has signed up from their server yet.'
                                : `${n} sign-up${n === 1 ? '' : 's'} made from their server will come off the roster, and each person gets a DM.`;
                            const repeats = ev.recurType ? ' It applies to the later repeats too.' : '';
                            if (
                              confirm(
                                `Remove ${s.guildName} from "${ev.name}"?\n\n${signUps} The event is taken out of their Discord.${repeats}\n\nYou can invite them again later; they'd have to accept.`,
                              )
                            )
                              cancelShareMutation.mutate(s.id);
                          }}
                          disabled={cancelShareMutation.isPending}
                          className="px-2 py-0.5 rounded text-[11px] font-bold uppercase tracking-wide bg-primary-foreground/10 hover:bg-red-500/30 transition-colors disabled:opacity-50"
                        >
                          Remove
                        </button>
                      )}
                    </div>
                  )}
                </div>
              );
            })}

            {/* Inline guild picker — hidden for completed events */}
            {ev.status !== 'COMPLETED' && sharePickerOpen && (
              <div className="flex items-center gap-2 flex-wrap mt-1">
                <select
                  value={selectedGuildId}
                  onChange={(e) => setSelectedGuildId(e.target.value)}
                  className="flex-1 min-w-0 rounded-md bg-primary text-primary-foreground px-2 py-1.5 text-sm border-2 border-primary-foreground/20 focus:outline-none"
                >
                  <option value="">— Select an ally —</option>
                  {(shareable?.allies ?? [])
                    .filter((a) => !ev.shares.some((s) => s.guildDiscordId === a.guild.guildId))
                    .map((a) => (
                      <option key={a.guild.guildId} value={a.guild.guildId}>
                        {a.guild.name}
                        {a.postsAutomatically ? ' (posts automatically)' : ''}
                      </option>
                    ))}
                </select>
                <button
                  disabled={!selectedGuildId || inviteGuildMutation.isPending}
                  onClick={() => inviteGuildMutation.mutate(selectedGuildId)}
                  className="px-3 py-1.5 rounded text-[12px] font-bold uppercase tracking-wide bg-sky-600 hover:bg-sky-500 text-white transition-colors disabled:opacity-50"
                >
                  {inviteGuildMutation.isPending ? 'Sharing…' : 'Share'}
                </button>
                <button
                  onClick={() => {
                    setSharePickerOpen(false);
                    setSelectedGuildId('');
                    setShareError(null);
                  }}
                  className="px-2 py-1.5 rounded text-[12px] font-bold uppercase tracking-wide bg-primary-foreground/10 hover:bg-primary-foreground/20 transition-colors"
                >
                  Cancel
                </button>
              </div>
            )}

            {/* Action buttons row — hidden for completed events */}
            {ev.status !== 'COMPLETED' && (
              <div className="flex gap-2 flex-wrap pt-1">
                {!sharePickerOpen && (
                  <button
                    onClick={() => setSharePickerOpen(true)}
                    className="px-3 py-1 rounded text-[11px] font-bold uppercase tracking-wide bg-primary-foreground/10 hover:bg-primary-foreground/20 transition-colors"
                  >
                    + Share with an ally
                  </button>
                )}
              </div>
            )}
            {shareError && <p className="text-sm text-red-300">{shareError}</p>}
            {sharePickerOpen && shareable && shareable.allies.length === 0 && (
              <p className="text-sm opacity-70">
                You have no allies yet.{' '}
                <Link to={`/dashboard/servers/${guildId}/settings/allies`} className="underline">
                  Add allies
                </Link>{' '}
                to share events with them.
              </p>
            )}
          </div>
        </div>
      ) : null}

      {/* Partner API (v1.80.0): which partner orgs' tools see this event — host event creators only */}
      {canManage && <EventPartnersRow guildId={guildId} event={ev} rowCls={rowCls} labelCls={labelCls} />}

      {templateName !== null && (
        <form
          className="flex flex-wrap items-center gap-2 bg-primary px-5 pt-4 text-primary-foreground"
          onSubmit={(e) => {
            e.preventDefault();
            if (templateName.trim()) saveTemplate.mutate(templateName.trim());
          }}
        >
          <span className="text-sm">Template name</span>
          <input
            autoFocus
            maxLength={200}
            value={templateName}
            onChange={(e) => setTemplateName(e.target.value)}
            className="min-w-0 flex-1 rounded-md bg-primary px-3 py-1.5 text-sm text-primary-foreground border-2 border-primary-foreground/30 focus:outline-none focus:ring-2 focus:ring-primary-foreground/40"
          />
          <Button type="submit" size="sm" disabled={saveTemplate.isPending || !templateName.trim()}>
            {saveTemplate.isPending ? 'Saving…' : 'Save template'}
          </Button>
          <Button type="button" size="sm" variant="ghost" onClick={() => setTemplateName(null)}>
            Cancel
          </Button>
          <p className="w-full text-xs text-primary-foreground/60">
            Copies the roles, voice channels and details
            {ev.briefingPublished ? ', and the briefing' : ' (and the briefing, if there is one)'}. New events made from
            the template get its briefing as a draft.
          </p>
          {saveTemplate.isError && (
            <p className="w-full text-xs text-red-400">
              {saveTemplate.error instanceof Error ? saveTemplate.error.message : 'Could not save the template'}
            </p>
          )}
        </form>
      )}

      {/* Footer actions */}
      <div className="flex items-center gap-2 bg-primary px-5 py-4">
        {ev.discordEventId == null && ev.status === 'PENDING' && (
          <p className="text-base text-primary-foreground/60 mr-auto">Discord sync pending…</p>
        )}
        <div className="flex gap-2 ml-auto">
          {(ev.briefingPublished || canManage) && (
            <Button
              size="sm"
              asChild
              className="gap-1 bg-primary text-primary-foreground border-2 border-primary-foreground hover:bg-accent hover:text-accent-foreground"
            >
              <Link
                to={`/dashboard/servers/${guildId}/events/${ev.id}/briefing${!ev.briefingPublished && canManage ? '?mode=edit' : ''}`}
              >
                <ClipboardList className="h-3.5 w-3.5" />
                {ev.briefingPublished ? 'Briefing' : 'Write briefing'}
              </Link>
            </Button>
          )}
          {canManage &&
            ev.vcIds.length === 0 &&
            (ev.vcNames.length > 0 || ev.briefingChannel) &&
            (ev.status === 'PENDING' || ev.status === 'ACTIVE') && (
              <Button
                size="sm"
                className="gap-1 bg-primary text-primary-foreground border-2 border-primary-foreground hover:bg-accent hover:text-accent-foreground"
                onClick={() => createVcsMutation.mutate()}
                disabled={createVcsMutation.isPending || createVcsMutation.isSuccess}
              >
                <Mic className="h-3.5 w-3.5" />
                {createVcsMutation.isPending ? 'Creating…' : createVcsMutation.isSuccess ? 'Queued' : 'Create VCs'}
              </Button>
            )}
          {canManage && ev.vcNames.length > 0 && (ev.status === 'PENDING' || ev.status === 'ACTIVE') && (
            <Button
              size="sm"
              role="switch"
              aria-checked={ev.vcPtt}
              title={
                ev.vcPtt
                  ? "Everyone in this event's voice channels has to use push-to-talk. Click to allow voice activity."
                  : "Make this event's voice channels push-to-talk, right away if they're open."
              }
              className={`gap-1 border-2 border-primary-foreground hover:bg-accent hover:text-accent-foreground ${
                ev.vcPtt ? 'bg-primary-foreground text-primary' : 'bg-primary text-primary-foreground'
              }`}
              onClick={() => pttMutation.mutate(!ev.vcPtt)}
              disabled={pttMutation.isPending}
            >
              <Mic className="h-3.5 w-3.5" />
              {ev.vcPtt ? 'Push-to-talk: On' : 'Push-to-talk: Off'}
            </Button>
          )}
          {canManage && ev.status === 'ENDED' && (
            <Button
              size="sm"
              asChild
              className="gap-1 bg-primary text-primary-foreground border-2 border-primary-foreground hover:bg-accent hover:text-accent-foreground"
            >
              <Link to={`/dashboard/servers/${guildId}/events/${ev.id}/audit`}>
                <CheckCircle2 className="h-3.5 w-3.5" />
                Complete Event
              </Link>
            </Button>
          )}
          {canManage && (ev.status === 'ENDED' || ev.status === 'ACTIVE') && lootSession?.status === 'OPEN' && (
            <Button
              size="sm"
              asChild
              className="gap-1 bg-primary text-primary-foreground border-2 border-primary-foreground hover:bg-accent hover:text-accent-foreground"
            >
              <Link to={`/dashboard/servers/${guildId}/events/${ev.id}/loot`}>
                <PlayCircle className="h-3.5 w-3.5" />
                Resume Loot
              </Link>
            </Button>
          )}
          {canManage && ev.status === 'ACTIVE' && !lootSession && (
            <Button
              size="sm"
              asChild
              className="gap-1 bg-primary text-primary-foreground border-2 border-primary-foreground hover:bg-accent hover:text-accent-foreground"
            >
              <Link to={`/dashboard/servers/${guildId}/events/${ev.id}/loot`}>
                <PlayCircle className="h-3.5 w-3.5" />
                Start Loot
              </Link>
            </Button>
          )}
          {canManage && ev.status === 'COMPLETED' && lootSession?.status === 'OPEN' && (
            <Button
              size="sm"
              asChild
              className="gap-1 bg-primary text-primary-foreground border-2 border-primary-foreground hover:bg-accent hover:text-accent-foreground"
            >
              <Link to={`/dashboard/servers/${guildId}/events/${ev.id}/loot`}>
                <PlayCircle className="h-3.5 w-3.5" />
                Resume Loot
              </Link>
            </Button>
          )}
          {canManage && ev.status === 'COMPLETED' && lootSession?.status === 'COMPLETED' && (
            <Button
              size="sm"
              asChild
              className="gap-1 bg-primary text-primary-foreground border-2 border-primary-foreground hover:bg-accent hover:text-accent-foreground"
            >
              <Link to={`/dashboard/servers/${guildId}/events/${ev.id}/loot`}>
                <Package className="h-3.5 w-3.5" />
                Loot
              </Link>
            </Button>
          )}
          {canManage && templateName === null && !saveTemplate.isSuccess && (
            <Button
              size="sm"
              className="gap-1 bg-primary text-primary-foreground border-2 border-primary-foreground hover:bg-accent hover:text-accent-foreground"
              onClick={() => setTemplateName(ev.name)}
              title="Save this event's details and briefing as a template"
            >
              <LayoutTemplate className="h-3.5 w-3.5" />
              Save as template
            </Button>
          )}
          {saveTemplate.isSuccess && (
            <Button
              size="sm"
              asChild
              className="gap-1 bg-primary text-primary-foreground border-2 border-primary-foreground hover:bg-accent hover:text-accent-foreground"
            >
              <Link to={`/dashboard/servers/${guildId}/templates`}>
                <Check className="h-3.5 w-3.5" />
                Saved: open templates
              </Link>
            </Button>
          )}
          {isManager && (ev.status === 'ENDED' || ev.status === 'COMPLETED') && (
            <Button
              size="sm"
              className="gap-1 bg-primary text-primary-foreground border-2 border-primary-foreground hover:bg-accent hover:text-accent-foreground"
              onClick={onRepeat}
            >
              <RotateCcw className="h-3.5 w-3.5" />
              Repeat
            </Button>
          )}
          {canManage && ev.status === 'COMPLETED' && (
            <Button
              size="sm"
              variant="outline"
              className="gap-1"
              onClick={() => {
                if (
                  confirm(
                    `Re-open "${ev.name}"? The event will return to ENDED status and the loot session (if any) will re-open. Rosters are retained.`,
                  )
                ) {
                  reopenMutation.mutate();
                }
              }}
              disabled={reopenMutation.isPending}
            >
              <LockOpen className="h-3.5 w-3.5" />
              {reopenMutation.isPending ? 'Re-opening…' : 'Re-open'}
            </Button>
          )}
          {canManage && ev.recurType && ev.status !== 'COMPLETED' && ev.status !== 'CANCELLED' && (
            <Button
              size="sm"
              variant="outline"
              className="gap-1"
              onClick={() => {
                const msg =
                  ev.status === 'PENDING'
                    ? `Stop repeating "${ev.name}"?\n\nThis upcoming occurrence will be cancelled (its Discord event and thread are taken down) and no more will be scheduled.`
                    : `Stop repeating "${ev.name}"?\n\nThis occurrence finishes as normal, but no more will be scheduled.`;
                if (confirm(msg)) stopRepeatMutation.mutate();
              }}
              disabled={stopRepeatMutation.isPending}
            >
              <StopCircle className="h-3.5 w-3.5" />
              {stopRepeatMutation.isPending ? 'Stopping…' : 'Stop Repeating'}
            </Button>
          )}
          {canManage && ev.status !== 'COMPLETED' && ev.status !== 'CANCELLED' && (
            <Button
              size="sm"
              className="gap-1 bg-primary text-primary-foreground border-2 border-primary-foreground hover:bg-accent hover:text-accent-foreground"
              onClick={onEdit}
            >
              <Pencil className="h-3.5 w-3.5" />
              Edit
            </Button>
          )}
          {canManage && ev.status === 'PENDING' && (
            <Button
              size="sm"
              className="gap-1 bg-primary text-primary-foreground border-2 border-primary-foreground hover:bg-accent hover:text-accent-foreground"
              onClick={() => startMutation.mutate()}
              disabled={startMutation.isPending}
            >
              <PlayCircle className="h-3.5 w-3.5" />
              {startMutation.isPending ? 'Starting…' : 'Start Event'}
            </Button>
          )}
          {canEnd && canManage && (
            <Button
              size="sm"
              className="gap-1 bg-primary text-primary-foreground border-2 border-primary-foreground hover:bg-accent hover:text-accent-foreground"
              onClick={() => {
                if (confirm(`End "${ev.name}"? The bot will clean up VCs and archive the forum thread.`)) {
                  endMutation.mutate();
                }
              }}
              disabled={endMutation.isPending}
            >
              <StopCircle className="h-3.5 w-3.5" />
              {endMutation.isPending ? 'Ending…' : 'End Event'}
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}

// ── Event row (Fleet Manager style) ──────────────────────────────────────────

function EventCard({
  event,
  userId,
  onClick,
}: {
  event: EventDto;
  guildId: string;
  userId?: string;
  onClick: () => void;
}) {
  const start = new Date(event.startTime);
  const month = start.toLocaleDateString('en', { month: 'short' });
  const day = start.getDate();
  const time = start.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  const location = event.musterPoint ?? '—';
  const userRsvp = userId ? event.rsvps.find((r) => r.userId === userId) : undefined;
  const userRoleName = userRsvp?.tentative
    ? 'Maybe'
    : userRsvp?.role
      ? (event.roles.find((r) => (r.id ?? r.name) === userRsvp.role)?.name ?? userRsvp.role)
      : null;

  return (
    <button
      onClick={onClick}
      className="group w-full text-left flex items-center bg-primary text-primary-foreground hover:bg-background hover:text-primary transition-colors border-b border-black"
    >
      {/* Date */}
      <div className="w-20 shrink-0 flex items-center justify-center px-3 py-3">
        <div className="w-12 border-2 border-current rounded-sm overflow-hidden">
          <div className="bg-current/25 border-b-2 border-current text-center px-1 py-0.5">
            <span className="text-[10px] font-black uppercase tracking-widest leading-none">{month}</span>
          </div>
          <div className="flex items-center justify-center py-2">
            <span className="text-[28px] font-black leading-none">{day}</span>
          </div>
        </div>
      </div>

      {/* Time */}
      <div className="hidden sm:block w-28 shrink-0 px-4 py-3">
        <span className="text-[21px] font-medium">{time}</span>
      </div>

      {/* Event */}
      <div className="flex-1 px-4 py-3 min-w-0">
        <p className="font-semibold line-clamp-2 text-[21px] leading-tight">{event.name}</p>
        {/* Time + status visible only on mobile */}
        {/* Full colour (it used to be faded to about half, hard to read on gold), and the time never wraps. */}
        <div className="sm:hidden flex flex-wrap items-center gap-x-3 gap-y-1 mt-1">
          <span className="text-[15px] font-medium whitespace-nowrap">{time}</span>
          {userRsvp && (
            <span className="text-[12px] font-semibold uppercase tracking-wide border border-current rounded-sm px-1.5 leading-5">
              Rostered
            </span>
          )}
        </div>
        {event.recurType && (
          <p className="text-[15px] opacity-60 line-clamp-2">
            {event.recurLabel ?? RECUR_LABELS[event.recurType] ?? event.recurType}
          </p>
        )}
      </div>

      {/* Location */}
      <div className="hidden lg:block w-52 shrink-0 px-4 py-3">
        <span className="text-[21px] leading-snug">{location}</span>
      </div>

      {/* Status */}
      <div className="hidden sm:flex w-28 shrink-0 px-4 py-3 flex-col items-center justify-center gap-1">
        <span className="text-[21px] font-medium">{userRsvp ? 'Rostered' : '—'}</span>
        {(event.status === 'ENDED' || event.status === 'ACTIVE' || event.status === 'CANCELLED') && (
          <span
            className={`rounded-sm px-2 py-0.5 text-[10px] font-bold uppercase tracking-widest ${STATUS_BADGE[event.status]}`}
          >
            {event.status}
          </span>
        )}
      </div>

      {/* Role */}
      <div className="hidden md:block 2xl:hidden w-28 shrink-0 px-4 py-3">
        <span className="text-[21px] line-clamp-2">{userRoleName ?? '—'}</span>
      </div>

      {/* Actions */}
      <div className="w-24 shrink-0 px-4 py-3 flex justify-end">
        <span className="rounded p-1.5 bg-primary text-primary-foreground group-hover:bg-background group-hover:text-primary transition-colors">
          <ChevronsRight className="h-12 w-12 stroke-[3]" />
        </span>
      </div>
    </button>
  );
}

// ── Pending share card (receiving guild view) ─────────────────────────────────

function PendingShareCard({ event, guildId, onRespond }: { event: EventDto; guildId: string; onRespond: () => void }) {
  const queryClient = useQueryClient();
  const start = new Date(event.startTime);
  const month = start.toLocaleDateString('en', { month: 'short' });
  const day = start.getDate();
  const time = start.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });

  const acceptMutation = useMutation({
    mutationFn: () => eventsApi.respondToShare(guildId, event.id, 'accept'),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['events', guildId, 'pending-shares'] });
      queryClient.invalidateQueries({ queryKey: ['events', guildId, 'upcoming'] });
      onRespond();
    },
  });

  const declineMutation = useMutation({
    mutationFn: () => eventsApi.respondToShare(guildId, event.id, 'decline'),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['events', guildId, 'pending-shares'] });
      onRespond();
    },
  });

  const isMutating = acceptMutation.isPending || declineMutation.isPending;

  return (
    <div className="flex items-center bg-primary text-primary-foreground border-b border-black">
      {/* Date */}
      <div className="w-20 shrink-0 flex items-center justify-center px-3 py-3">
        <div className="w-12 border-2 border-current rounded-sm overflow-hidden">
          <div className="bg-current/25 border-b-2 border-current text-center px-1 py-0.5">
            <span className="text-[10px] font-black uppercase tracking-widest leading-none">{month}</span>
          </div>
          <div className="flex items-center justify-center py-2">
            <span className="text-[28px] font-black leading-none">{day}</span>
          </div>
        </div>
      </div>

      {/* Time */}
      <div className="hidden sm:block w-28 shrink-0 px-4 py-3">
        <span className="text-[21px] font-medium">{time}</span>
      </div>

      {/* Event info */}
      <div className="flex-1 px-4 py-3 min-w-0">
        <p className="font-semibold text-[18px] leading-tight line-clamp-1">{event.name}</p>
        <p className="text-[13px] opacity-70 mt-0.5 truncate">Shared by {event.hostGuildName ?? 'another server'}</p>
      </div>

      {/* Accept / Decline */}
      <div className="shrink-0 flex items-center gap-2 px-4 py-3">
        <button
          disabled={isMutating}
          onClick={() => acceptMutation.mutate()}
          className="px-3 py-1.5 rounded text-[12px] font-bold uppercase tracking-wide bg-green-600 hover:bg-green-500 text-white transition-colors disabled:opacity-50"
        >
          Accept
        </button>
        <button
          disabled={isMutating}
          onClick={() => declineMutation.mutate()}
          className="px-3 py-1.5 rounded text-[12px] font-bold uppercase tracking-wide bg-background/30 hover:bg-background/50 text-primary-foreground transition-colors disabled:opacity-50"
        >
          Decline
        </button>
      </div>
    </div>
  );
}

// ── Recent Loot card ──────────────────────────────────────────────────────────

function timeAgo(iso: string): string {
  const diff = Date.now() - new Date(iso).getTime();
  const mins = Math.floor(diff / 60_000);
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return `${Math.floor(hrs / 24)}d ago`;
}

function RecentLootCard({ guildId }: { guildId: string }) {
  const { user } = useAuth();
  const dkpLabel = useDkpLabel(guildId);
  const { data, isLoading } = useQuery({
    queryKey: ['loot', 'recent', guildId],
    queryFn: () => lootApi.getRecent(guildId),
  });

  const event = data as RecentLootEvent | null | undefined;

  return (
    <div className="h-full flex flex-col rounded-xl border border-border bg-card p-5">
      <div className="flex items-center justify-between mb-4 shrink-0">
        <div className="flex items-center gap-2">
          <Package className="h-4 w-4 text-muted-foreground" />
          <h2 className="text-sm font-semibold">Recent Loot</h2>
        </div>
        {event && (
          <span className="text-xs text-muted-foreground">
            {event.eventName} · {timeAgo(event.sessionUpdatedAt)}
          </span>
        )}
      </div>

      <div className="flex-1 overflow-y-auto min-h-0">
        {isLoading ? (
          <div className="space-y-2">
            {[1, 2, 3].map((i) => (
              <Skeleton key={i} className="h-10 rounded-lg" />
            ))}
          </div>
        ) : !event || event.items.length === 0 ? (
          <p className="text-sm text-muted-foreground italic">No loot awarded yet.</p>
        ) : (
          <ul className="divide-y divide-border">
            {event.items.map((item) => (
              <li key={item.id} className="py-2.5 first:pt-0 last:pb-0">
                <p className="text-sm font-medium">{item.name}</p>
                <p className="text-xs text-muted-foreground mt-0.5">
                  {resolveUsername(item.winner.userId, item.winner.username, user?.id)}
                  {item.winner.rollValue != null && (
                    <span className="ml-1.5 text-primary">🎲 {item.winner.rollValue}</span>
                  )}
                  {item.winner.dkpSpent != null && item.winner.dkpSpent > 0 && (
                    <span className="ml-1.5 text-amber-500">
                      {item.winner.dkpSpent} {dkpLabel}
                    </span>
                  )}
                </p>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

// ── Page ──────────────────────────────────────────────────────────────────────

export function ServerPage() {
  const { guildId } = useParams<{ guildId: string }>();
  const { user, guilds } = useAuth();

  const [darkness, setDarkness] = useState(0);
  useEffect(() => {
    if (!user?.id) return;
    setDarkness(loadShade(user.id));
  }, [user?.id]);

  function handleDarknessChange(val: number) {
    setDarkness(val);
    applyShade(val);
    if (user?.id) saveShade(user.id, val);
  }

  const guild = guilds.find((g) => g.id === guildId);
  const isDiscordManager = !!guild && canManageGuild(guild);

  const myPermsQuery = useQuery({
    queryKey: ['my-permissions', guildId],
    queryFn: () => settingsApi.getMyPermissions(guildId!),
    // Everyone: managers need it too for the module switches (dkpEnabled below).
    enabled: !!guildId,
    staleTime: 5 * 60_000,
  });
  const isManager = isDiscordManager || (myPermsQuery.data?.canManageEvents ?? false);
  const canView = isManager || (myPermsQuery.data?.canViewEvents ?? false);
  const queryClient = useQueryClient();
  // ?tab=pending opens the invitations tab (the Open button on Discord share notices).
  const [searchParams] = useSearchParams();
  const [tab, setTab] = useState<Tab>(searchParams.get('tab') === 'pending' ? 'pending' : 'upcoming');
  const [view, setView] = useState<View>('table');
  const [detailEvent, setDetailEvent] = useState<EventDto | null>(null);
  const [repeatSource, setRepeatSource] = useState<EventDto | null>(null);
  const [repeatTemplateId, setRepeatTemplateId] = useState<string | null>(null);
  // "Use" on the Templates page lands here with ?newFrom=<template id> (v1.41.0).
  const [startTemplate, setStartTemplate] = useState<EventTemplateDto | null>(null);
  const [, setSearchParams] = useSearchParams();
  const newFrom = searchParams.get('newFrom');
  const openedFrom = useRef<string | null>(null);
  useEffect(() => {
    if (!newFrom || !guildId || openedFrom.current === newFrom) return;
    openedFrom.current = newFrom;
    eventTemplatesApi
      .get(guildId, newFrom)
      .then((t) => {
        setRepeatSource(null);
        setRepeatTemplateId(null);
        setStartTemplate(t);
        setView('create');
      })
      .catch(() => {
        /* gone or not allowed: just show the events */
      })
      .finally(() =>
        setSearchParams(
          (p) => {
            const n = new URLSearchParams(p);
            n.delete('newFrom');
            return n;
          },
          { replace: true },
        ),
      );
  }, [newFrom, guildId, setSearchParams]);

  const upcomingQuery = useQuery({
    queryKey: ['events', guildId, 'upcoming'],
    queryFn: () => eventsApi.list(guildId!),
    enabled: !!guildId,
    retry: 1,
  });

  // DKP on/off comes from my-permissions, which every member gets (and which
  // counts a module a platform admin hid as off). The settings route is for
  // module editors only, so members never saw an open auction here before.
  const dkpEnabled = myPermsQuery.data?.dkpEnabled ?? false;

  const auctionsLive = useLiveQueries(dkpEnabled ? [guildId && `auctions:${guildId}`] : [], [['auctions', guildId]]);
  const openAuctionQuery = useQuery({
    queryKey: ['auctions', guildId, 'open'],
    queryFn: () => auctionsApi.list(guildId!),
    enabled: !!guildId && dkpEnabled,
    refetchInterval: auctionsLive ? LIVE_SAFETY_MS : 10_000,
    select: (data) => data.find((a) => a.status === 'OPEN'),
  });

  // Past events load 50 at a time; Show more fetches the next 50 (v1.12.0).
  const completedQuery = useInfiniteQuery({
    queryKey: ['events', guildId, 'completed'],
    queryFn: ({ pageParam }) => eventsApi.listCompleted(guildId!, pageParam),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => (last.length === eventsApi.pageSize ? last[last.length - 1]!.id : undefined),
    select: (d) => d.pages.flat(),
    enabled: !!guildId && tab === 'completed',
    retry: 1,
  });

  const pendingSharesQuery = useQuery({
    queryKey: ['events', guildId, 'pending-shares'],
    queryFn: () => eventsApi.listPendingShares(guildId!),
    enabled: !!guildId && isManager,
    retry: 1,
    refetchInterval: 30_000,
  });
  const pendingShareCount = pendingSharesQuery.data?.length ?? 0;

  const active = tab === 'upcoming' ? upcomingQuery : tab === 'completed' ? completedQuery : pendingSharesQuery;

  function openDetail(event: EventDto) {
    setDetailEvent(event);
    setView('detail');
  }

  function closePanel() {
    setView('table');
    setDetailEvent(null);
    setRepeatSource(null);
    setRepeatTemplateId(null);
    setStartTemplate(null);
  }

  async function openRepeat(event: EventDto) {
    try {
      const tmpl = await eventsApi.getOrCreateEventTemplate(guildId!, event.id);
      setRepeatTemplateId(tmpl.id);
    } catch {
      setRepeatTemplateId(null);
    }
    setRepeatSource(event);
    setView('create');
  }

  const openAuction = openAuctionQuery.data;

  return (
    <div className="h-full -m-6 overflow-hidden flex flex-col gap-6 p-6">
      {/* Active auction notification */}
      {openAuction && (
        <div className="shrink-0 flex items-center justify-between rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2.5 gap-3">
          <div className="flex items-center gap-2 min-w-0">
            <Gavel className="h-4 w-4 shrink-0 text-amber-500" />
            <span className="text-sm font-medium truncate text-amber-600 dark:text-amber-400">
              Live auction: <span className="font-semibold">{openAuction.title}</span>
              {openAuction.bids.length > 0 &&
                ` · ${openAuction.bids.length} bid${openAuction.bids.length !== 1 ? 's' : ''}`}
              {openAuction.secondsRemaining > 0 && ` · ${Math.ceil(openAuction.secondsRemaining / 60)}m left`}
            </span>
          </div>
          <Button
            size="sm"
            className="shrink-0 h-7 text-xs bg-amber-500 hover:bg-amber-600 text-white border-0"
            asChild
          >
            <Link to={`/dashboard/servers/${guildId}/auctions`}>Bid Now</Link>
          </Button>
        </div>
      )}

      {/* Setup checklist for officers, until it's done or hidden (v1.15.0) */}
      <SetupChecklist guildId={guildId!} variant="card" />

      {/* Responsive two-column layout: events left, loot right */}
      <div className={`flex-1 min-h-0 grid grid-cols-1 gap-6 w-full${canView ? ' 2xl:grid-cols-[1fr_380px]' : ''}`}>
        {/* Events panel – Fleet Manager style */}
        <div className="min-h-0 flex flex-col overflow-hidden rounded-xl border border-border">
          {/* Hazard stripe */}
          <div
            style={{
              background:
                'repeating-linear-gradient(-45deg, #181818 0px, #181818 8px, hsl(var(--primary)) 8px, hsl(var(--primary)) 12px)',
            }}
            className="h-2 shrink-0"
          />

          {/* Header bar */}
          <div className="shrink-0 flex flex-wrap items-center justify-between gap-2 bg-card px-4 py-3 border-b border-border">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-2 min-w-0">
              <span className="font-condensed text-xl sm:text-2xl font-bold uppercase tracking-widest text-white sm:px-6">
                Event Manager
              </span>
              {view === 'table' && (
                <div className="flex gap-1">
                  {(['upcoming', 'completed'] as Tab[]).map((t) => (
                    <button
                      key={t}
                      onClick={() => setTab(t)}
                      className={`px-3 py-1 rounded text-[11px] font-bold uppercase tracking-wide transition-colors ${
                        tab === t ? 'bg-primary text-primary-foreground' : 'text-muted-foreground hover:text-foreground'
                      }`}
                    >
                      {t}
                    </button>
                  ))}
                  {isManager && (
                    <button
                      onClick={() => setTab('pending')}
                      className={`relative px-3 py-1 rounded text-[11px] font-bold uppercase tracking-wide transition-colors ${
                        tab === 'pending'
                          ? 'bg-primary text-primary-foreground'
                          : 'text-muted-foreground hover:text-foreground'
                      }`}
                    >
                      Pending
                      {pendingShareCount > 0 && (
                        <span className="absolute -top-1 -right-1 h-4 min-w-4 rounded-full bg-sky-500 text-white text-[9px] font-bold flex items-center justify-center px-0.5">
                          {pendingShareCount}
                        </span>
                      )}
                    </button>
                  )}
                </div>
              )}
            </div>
            <div className="flex items-center gap-3">
              <div className="hidden sm:flex items-center gap-2" title="Adjust gold shade">
                <span className="text-[10px] font-bold uppercase tracking-widest text-muted-foreground hidden sm:block">
                  Shade
                </span>
                <input
                  type="range"
                  min={0}
                  max={100}
                  value={darkness}
                  onChange={(e) => handleDarknessChange(Number(e.target.value))}
                  className="w-24 cursor-pointer"
                  style={{ accentColor: 'hsl(var(--primary))' }}
                />
              </div>
              {isManager && view === 'table' && (
                <Button size="sm" variant="secondary" asChild>
                  <Link to={`/dashboard/servers/${guildId}/templates`}>
                    <LayoutTemplate className="h-3.5 w-3.5" />
                    Templates
                  </Link>
                </Button>
              )}
              {isManager && view === 'table' && (
                <Button size="sm" onClick={() => setView('create')}>
                  <Plus className="h-3.5 w-3.5" />
                  Create Event
                </Button>
              )}
              {view !== 'table' && (
                <Button
                  size="icon"
                  variant="ghost"
                  className="h-8 w-8 bg-primary text-primary-foreground hover:bg-accent hover:text-accent-foreground"
                  onClick={
                    view === 'edit'
                      ? () => setView('detail')
                      : view === 'create' && repeatSource
                        ? () => {
                            setRepeatSource(null);
                            setView('detail');
                          }
                        : closePanel
                  }
                >
                  <X className="h-4 w-4" />
                </Button>
              )}
            </div>
          </div>

          {/* Create form */}
          {view === 'create' && (
            <div className={`flex-1 overflow-y-auto ${panelScrollCls}`}>
              <EventCreateForm
                guildId={guildId!}
                onSuccess={() => {
                  queryClient.invalidateQueries({ queryKey: ['events', guildId, 'upcoming'] });
                  setRepeatSource(null);
                  setRepeatTemplateId(null);
                  setStartTemplate(null);
                  setView('table');
                }}
                onCancel={closePanel}
                repeatSource={repeatSource ?? undefined}
                fromTemplateId={repeatTemplateId ?? undefined}
                startTemplate={startTemplate ?? undefined}
                isManager={isManager}
              />
            </div>
          )}

          {/* Detail view */}
          {view === 'detail' && detailEvent && (
            <div className={`flex-1 overflow-y-auto ${panelScrollCls}`}>
              <EventDetailView
                event={detailEvent}
                guildId={guildId!}
                isManager={isManager}
                canAnswerShares={isDiscordManager}
                userId={user?.id}
                onEdit={() => setView('edit')}
                onRepeat={() => openRepeat(detailEvent)}
                onClose={closePanel}
              />
            </div>
          )}

          {/* Edit view */}
          {view === 'edit' && detailEvent && (
            <div className={`flex-1 overflow-y-auto ${panelScrollCls}`}>
              <EventEditView
                event={detailEvent}
                guildId={guildId!}
                onDone={() => setView('detail')}
                onCancel={() => setView('detail')}
              />
            </div>
          )}

          {/* Table view */}
          {view === 'table' && (
            <div className="flex-1 flex flex-col overflow-hidden">
              <div className="shrink-0 flex items-center bg-secondary text-primary text-[15px] font-condensed font-bold uppercase tracking-widest border-b border-border">
                <div className="w-20 shrink-0 px-4 py-2">Date</div>
                <div className="hidden sm:block w-28 shrink-0 px-4 py-2">Time</div>
                <div className="flex-1 px-4 py-2">Event</div>
                <div className="hidden lg:block w-52 shrink-0 px-4 py-2">Location</div>
                <div className="hidden sm:block w-28 shrink-0 px-4 py-2">Status</div>
                <div className="hidden md:block 2xl:hidden w-28 shrink-0 px-4 py-2">Role</div>
                <div className="hidden sm:block w-24 shrink-0 px-4 py-2 text-center">Actions</div>
              </div>

              {active.isError && (
                <div className="px-4 py-3 text-sm text-destructive bg-destructive/10 border-b border-border">
                  Failed to load events: {(active.error as Error)?.message ?? 'Unknown error'}
                </div>
              )}

              {active.isLoading ? (
                <div className="flex-1 bg-primary">
                  {[1, 2, 3].map((i) => (
                    <Skeleton key={i} className="h-14 rounded-none border-b border-border last:border-b-0" />
                  ))}
                </div>
              ) : active.isError && !active.data?.length ? null : !active.data || active.data.length === 0 ? (
                <div className="flex-1 flex flex-col items-center justify-center text-center bg-primary">
                  <CalendarDays className="h-7 w-7 text-primary-foreground mb-2" />
                  <p className="text-sm text-primary-foreground">
                    {tab === 'upcoming'
                      ? 'No upcoming events.'
                      : tab === 'completed'
                        ? 'No completed events yet.'
                        : 'No pending event invites.'}
                  </p>
                  {tab === 'upcoming' && isManager && (
                    <Button
                      size="sm"
                      className="mt-3 bg-background text-primary hover:bg-background/80 hover:text-primary"
                      onClick={() => setView('create')}
                    >
                      Create your first event
                    </Button>
                  )}
                </div>
              ) : (
                <div className={`flex-1 overflow-y-auto bg-primary ${panelScrollCls}`}>
                  {tab === 'pending'
                    ? active.data.map((e) => (
                        <PendingShareCard key={e.id} event={e} guildId={guildId!} onRespond={() => {}} />
                      ))
                    : active.data.map((e) => (
                        <EventCard
                          key={e.id}
                          event={e}
                          guildId={guildId!}
                          userId={user?.id}
                          onClick={() => openDetail(e)}
                        />
                      ))}
                  {tab === 'completed' && completedQuery.hasNextPage && (
                    <div className="flex justify-center p-4">
                      <Button
                        size="sm"
                        className="bg-background text-primary hover:bg-background/80 hover:text-primary"
                        disabled={completedQuery.isFetchingNextPage}
                        onClick={() => completedQuery.fetchNextPage()}
                      >
                        {completedQuery.isFetchingNextPage ? 'Loading…' : 'Show more'}
                      </Button>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
        </div>

        {/* Recent Loot column — only shown at lg+ where the two-column layout is active */}
        {canView && (
          <div className="hidden 2xl:flex flex-col min-h-0">
            <RecentLootCard guildId={guildId!} />
          </div>
        )}
      </div>
    </div>
  );
}
