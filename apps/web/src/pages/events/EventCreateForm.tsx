import { useState, useRef, useEffect } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Plus, Trash2, Upload, Check, LayoutTemplate, ChevronDown, BarChart2, Network } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { eventsApi } from '@/api/events';
import { imagesApi } from '@/api/images';
import { Link } from 'react-router-dom';
import { alliesApi } from '@/api/allies';
import type { CreateEventBody, EventDto, EventPoll, EventRole, EventTemplateDto } from '@dem/shared';
import { RECUR_TYPES, isRecurType, recurrenceOptions, describeRecurrence, upcomingOccurrences } from '@dem/shared';

const API_BASE = import.meta.env.VITE_API_URL ?? '';

function ensureRoleIds(roles: EventRole[]): EventRole[] {
  return roles.map((r) => (r.id ? r : { ...r, id: crypto.randomUUID() }));
}

const inputCls =
  'w-full rounded-md bg-primary text-primary-foreground placeholder:text-primary-foreground/50 px-3 py-2 text-lg border-2 border-primary-foreground/20 focus:outline-none focus:ring-2 focus:ring-primary-foreground/40';

const rowCls =
  'flex flex-col sm:flex-row sm:items-start gap-1.5 sm:gap-4 bg-primary text-primary-foreground px-5 py-3 border-b border-background/40';
const labelCls =
  'sm:w-36 shrink-0 font-condensed text-sm sm:text-base font-extrabold uppercase tracking-widest text-primary-foreground/90 sm:pt-2';

function RoleRow({
  role,
  onChange,
  onRemove,
  onEnter,
  inputRef,
  guildOptions,
}: {
  role: EventRole;
  onChange: (r: EventRole) => void;
  onRemove: () => void;
  onEnter: () => void;
  inputRef?: React.RefCallback<HTMLInputElement>;
  guildOptions?: { guildId: string; label: string }[];
}) {
  return (
    <div className="flex flex-wrap gap-2 items-center">
      <input
        ref={inputRef}
        className={`${inputCls} min-w-0 flex-1 basis-40`}
        placeholder="Role name (e.g. Tank)"
        value={role.name}
        onChange={(e) => onChange({ ...role, name: e.target.value })}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            onEnter();
          }
        }}
      />
      <input
        type="number"
        min={1}
        max={99}
        className="w-20 shrink-0 rounded-md bg-primary text-primary-foreground placeholder:text-primary-foreground/50 px-3 py-2 text-lg border-2 border-primary-foreground/20 focus:outline-none focus:ring-2 focus:ring-primary-foreground/40"
        placeholder="Count"
        value={role.count}
        onChange={(e) => onChange({ ...role, count: Math.max(1, parseInt(e.target.value) || 1) })}
      />
      {guildOptions && (
        <select
          className="w-36 shrink-0 rounded-md bg-primary text-primary-foreground px-2 py-2 text-sm border-2 border-primary-foreground/20 focus:outline-none focus:ring-2 focus:ring-primary-foreground/40"
          value={role.guildId ?? ''}
          onChange={(e) => onChange({ ...role, guildId: e.target.value || null })}
        >
          <option value="">All servers</option>
          {guildOptions.map((g) => (
            <option key={g.guildId} value={g.guildId}>
              {g.label}
            </option>
          ))}
        </select>
      )}
      <button
        type="button"
        onClick={onRemove}
        className="text-primary-foreground/60 hover:text-destructive transition-colors"
        title="Remove role"
      >
        <Trash2 className="h-4 w-4" />
      </button>
    </div>
  );
}

function VcRow({
  name,
  onChange,
  onRemove,
  onEnter,
  inputRef,
}: {
  name: string;
  onChange: (v: string) => void;
  onRemove: () => void;
  onEnter: () => void;
  inputRef?: React.RefCallback<HTMLInputElement>;
}) {
  return (
    <div className="flex gap-2 items-center">
      <input
        ref={inputRef}
        className={inputCls}
        placeholder="VC name (e.g. Squad Alpha)"
        value={name}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            onEnter();
          }
        }}
      />
      <button
        type="button"
        onClick={onRemove}
        className="text-primary-foreground/60 hover:text-destructive transition-colors"
        title="Remove VC"
      >
        <Trash2 className="h-4 w-4" />
      </button>
    </div>
  );
}

function TemplatesPanel({
  guildId,
  onSelect,
  onClose,
}: {
  guildId: string;
  onSelect: (t: EventTemplateDto) => void;
  onClose: () => void;
}) {
  const { data: templates = [], isLoading } = useQuery({
    queryKey: ['event-templates', guildId],
    queryFn: () => eventsApi.listEventTemplates(guildId),
  });

  return (
    <div className="bg-primary border-b border-background/40">
      <div className="flex items-center justify-between px-5 py-2 border-b border-background/20">
        <span className="font-condensed text-sm font-extrabold uppercase tracking-widest text-primary-foreground/80">
          Templates
        </span>
        <button
          type="button"
          onClick={onClose}
          className="text-primary-foreground/60 hover:text-primary-foreground text-xs uppercase tracking-wide"
        >
          Close
        </button>
      </div>
      {isLoading ? (
        <p className="px-5 py-3 text-sm text-primary-foreground/60">Loading…</p>
      ) : templates.length === 0 ? (
        <p className="px-5 py-3 text-sm text-primary-foreground/60 italic">
          No templates yet. Make them on the{' '}
          <Link to={`/dashboard/servers/${guildId}/templates`} className="underline">
            Templates page
          </Link>
          , or with Save as template on an event.
        </p>
      ) : (
        <ul>
          {templates.map((t) => (
            <li key={t.id}>
              <button
                type="button"
                onClick={() => {
                  onSelect(t);
                  onClose();
                }}
                className="w-full text-left px-5 py-2.5 hover:bg-accent hover:text-accent-foreground transition-colors flex items-center justify-between gap-4"
              >
                <div>
                  <p className="font-semibold text-base">{t.name}</p>
                  {t.description && (
                    <p className="text-sm text-primary-foreground/60 truncate max-w-xs">{t.description}</p>
                  )}
                </div>
                <span className="shrink-0 flex items-center gap-2 text-sm font-bold text-primary-foreground/60">
                  {t.hasBriefing && (
                    <span className="rounded-full border border-primary-foreground/40 px-2 py-0.5 text-[11px] font-semibold">
                      Briefing
                    </span>
                  )}
                  {t.useCount > 0 && `×${t.useCount}`}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export function EventCreateForm({
  guildId,
  onSuccess,
  onCancel,
  repeatSource,
  fromTemplateId: fromTemplateIdProp,
  startTemplate,
  isManager,
}: {
  guildId: string;
  onSuccess: () => void;
  onCancel: () => void;
  repeatSource?: EventDto;
  /** Stable EventTemplate ID resolved before the form opened — carries through regardless of name changes. */
  fromTemplateId?: string;
  /** "Use" on the Templates page (v1.41.0): the form starts filled from this template */
  startTemplate?: EventTemplateDto;
  isManager?: boolean;
}) {
  const queryClient = useQueryClient();

  const [name, setName] = useState(repeatSource?.name ?? '');
  const [description, setDescription] = useState(repeatSource?.description ?? '');
  const [musterPoint, setMusterPoint] = useState(repeatSource?.musterPoint ?? '');
  const [startDate, setStartDate] = useState('');
  const [startTime, setStartTime] = useState('');
  const [roles, setRoles] = useState<EventRole[]>(() => ensureRoleIds(repeatSource?.roles ?? []));
  const [vcNames, setVcNames] = useState<string[]>(repeatSource?.vcNames ?? []);
  const [briefingChannel, setBriefingChannel] = useState(repeatSource?.briefingChannel ?? false);
  const [vcPtt, setVcPtt] = useState(repeatSource?.vcPtt ?? false);
  const [duration, setDuration] = useState('120');
  const [selectedImageUrl, setSelectedImageUrl] = useState<string | null>(repeatSource?.imageUrl ?? null);
  const [formError, setFormError] = useState<string | null>(null);
  const [showTemplates, setShowTemplates] = useState(false);
  // fromTemplateIdProp is set when Repeat is clicked (stable, resolved before form opens).
  // Selecting from the Templates list overwrites it with the chosen template's ID.
  const [fromTemplateId, setFromTemplateId] = useState<string | undefined>(fromTemplateIdProp);
  // The chosen template, to say that its briefing comes along (v1.41.0).
  const [chosenTemplate, setChosenTemplate] = useState<EventTemplateDto | null>(null);
  const [recurType, setRecurType] = useState<string>(repeatSource?.recurType ?? '');
  // Repeat options are labelled from the chosen start ("Monthly on the 2nd Tuesday")
  // and scheduled in the organiser's own time zone, so they keep the same local time.
  const browserTimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  const startPreview = (() => {
    if (!startDate || !startTime) return null;
    const d = new Date(`${startDate}T${startTime}:00`);
    return isNaN(d.getTime()) ? null : d;
  })();
  const recurOptions = startPreview
    ? recurrenceOptions(startPreview, browserTimeZone)
    : RECUR_TYPES.filter((t) => t !== 'MONTHLY_LAST_WEEKDAY').map((type) => ({
        type,
        label: describeRecurrence(type),
      }));
  const recurPreview =
    startPreview && isRecurType(recurType) && recurOptions.some((o) => o.type === recurType)
      ? upcomingOccurrences(startPreview, { type: recurType, anchor: startPreview, timeZone: browserTimeZone }, 3)
      : [];
  // A changed date can rule out the chosen option (e.g. "last Friday"): fall back to plain monthly.
  const recurAvailable = !isRecurType(recurType) || recurOptions.some((o) => o.type === recurType);
  useEffect(() => {
    if (!recurAvailable) setRecurType('MONTHLY');
  }, [recurAvailable]);
  const [pollEnabled, setPollEnabled] = useState(false);
  const [pollQuestion, setPollQuestion] = useState('');
  const [pollOptions, setPollOptions] = useState<string[]>(['', '']);
  const [pollMultiselect, setPollMultiselect] = useState(false);
  const [pollDuration, setPollDuration] = useState(24);
  const [directInviteEnabled, setDirectInviteEnabled] = useState(false);
  const [directGuildIds, setDirectGuildIds] = useState<string[]>([]);
  const fileInputRef = useRef<HTMLInputElement>(null);

  // Refs for keyboard-driven add-row focus
  const roleInputRefs = useRef<(HTMLInputElement | null)[]>([]);
  const vcInputRefs = useRef<(HTMLInputElement | null)[]>([]);

  const { data: imageLibrary = [] } = useQuery({
    queryKey: ['images', guildId],
    queryFn: () => imagesApi.list(guildId),
  });

  // Allies only (v1.11.0). Each ally's own setting decides whether the event is
  // posted straight away or waits for their officers to accept it.
  const shareableQuery = useQuery({
    queryKey: ['allies', guildId, 'shareable'],
    queryFn: () => alliesApi.shareable(guildId),
    staleTime: 60_000,
    enabled: directInviteEnabled,
    retry: false,
  });
  const allies = shareableQuery.data?.allies ?? [];

  const uploadMutation = useMutation({
    mutationFn: (file: File) => imagesApi.upload(guildId, file),
    onSuccess: (img) => setSelectedImageUrl(img.url),
    onError: (err: Error) => setFormError(`Image upload failed: ${err.message}`),
  });

  const { mutate, isPending } = useMutation({
    mutationFn: (body: CreateEventBody) => eventsApi.create(guildId, body),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['events', guildId, 'upcoming'] });
      queryClient.invalidateQueries({ queryKey: ['event-templates', guildId] });
      onSuccess();
    },
    onError: (err: Error) => setFormError(err.message),
  });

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

  function applyTemplate(t: EventTemplateDto) {
    setName(t.name);
    setDescription(t.description ?? '');
    setMusterPoint(t.musterPoint ?? '');
    setRoles(ensureRoleIds(t.roles));
    setVcNames(t.vcNames);
    setBriefingChannel(t.briefingChannel);
    setVcPtt(t.vcPtt);
    setSelectedImageUrl(t.imageUrl ?? null);
    if (t.defaultDuration) setDuration(String(t.defaultDuration));
    setFromTemplateId(t.id);
    setChosenTemplate(t);
    setFormError(null);
  }

  // Opened from the Templates page: fill the form from that template once.
  const startedFrom = useRef<string | null>(null);
  useEffect(() => {
    if (startTemplate && startedFrom.current !== startTemplate.id) {
      startedFrom.current = startTemplate.id;
      applyTemplate(startTemplate);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [startTemplate]);

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setFormError(null);
    if (!name.trim()) {
      setFormError('Event name is required.');
      return;
    }
    if (!description.trim()) {
      setFormError('Description is required.');
      return;
    }
    if (!musterPoint.trim()) {
      setFormError('Muster Point is required (used as the Discord event location).');
      return;
    }
    if (!startDate || !startTime) {
      setFormError('Start date and time are required.');
      return;
    }
    const startIso = new Date(`${startDate}T${startTime}:00`);
    if (isNaN(startIso.getTime())) {
      setFormError('Invalid start date or time.');
      return;
    }
    const validRoles = roles.filter((r) => r.name.trim());
    if (validRoles.length === 0) {
      setFormError('At least one role is required.');
      return;
    }
    const durationMins = parseInt(duration) || 0;
    const endIso = durationMins > 0 ? new Date(startIso.getTime() + durationMins * 60_000) : undefined;

    let poll: EventPoll | undefined;
    if (pollEnabled) {
      const filteredOptions = pollOptions.map((o) => o.trim()).filter(Boolean);
      if (!pollQuestion.trim()) {
        setFormError('Poll question is required when poll is enabled.');
        return;
      }
      if (filteredOptions.length < 2) {
        setFormError('Poll requires at least 2 non-empty options.');
        return;
      }
      poll = {
        question: pollQuestion.trim(),
        options: filteredOptions,
        allowMultiselect: pollMultiselect,
        duration: pollDuration,
      };
    }

    mutate({
      name: name.trim(),
      description: description.trim(),
      musterPoint: musterPoint.trim(),
      startTime: startIso.toISOString(),
      endTime: endIso?.toISOString(),
      recurType: isRecurType(recurType) ? recurType : undefined,
      recurTimezone: isRecurType(recurType) ? browserTimeZone : undefined,
      roles: validRoles.map((r) => ({
        ...r,
        guildId: directInviteEnabled ? (r.guildId ?? null) : null,
      })),
      vcNames: vcNames.filter(Boolean),
      briefingChannel,
      vcPtt,
      imageUrl: selectedImageUrl ?? undefined,
      repeatFromTemplateId: fromTemplateId,
      poll,
      directGuildIds: directInviteEnabled && directGuildIds.length > 0 ? directGuildIds : undefined,
    });
  }

  return (
    <form onSubmit={handleSubmit}>
      {/* Templates + Poll toggle (manager only) */}
      {isManager && (
        <div className="flex flex-wrap items-center gap-2 bg-primary px-5 py-2 border-b border-background/40">
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="gap-1.5 bg-primary text-primary-foreground border-2 border-primary-foreground hover:bg-accent hover:text-accent-foreground"
            onClick={() => setShowTemplates((v) => !v)}
          >
            <LayoutTemplate className="h-3.5 w-3.5" />
            Templates
            <ChevronDown className={`h-3 w-3 transition-transform ${showTemplates ? 'rotate-180' : ''}`} />
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className={`gap-1.5 bg-primary border-2 transition-colors ${
              pollEnabled
                ? 'border-primary-foreground text-primary-foreground'
                : 'border-primary-foreground/30 text-primary-foreground/50 hover:border-primary-foreground hover:text-primary-foreground'
            }`}
            onClick={() => setPollEnabled((v) => !v)}
          >
            <BarChart2 className="h-3.5 w-3.5" />
            Poll
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className={`gap-1.5 bg-primary border-2 transition-colors ${
              directInviteEnabled
                ? 'border-primary-foreground text-primary-foreground'
                : 'border-primary-foreground/30 text-primary-foreground/50 hover:border-primary-foreground hover:text-primary-foreground'
            }`}
            onClick={() => {
              const next = !directInviteEnabled;
              setDirectInviteEnabled(next);
              if (!next) setDirectGuildIds([]);
            }}
          >
            <Network className="h-3.5 w-3.5" />
            Share with allies
          </Button>
          {repeatSource && (
            <span className="text-xs text-primary-foreground/60">
              Repeating: <span className="font-semibold">{repeatSource.name}</span>
            </span>
          )}
        </div>
      )}

      {/* Ally picker */}
      {directInviteEnabled && (
        <div className="bg-primary px-5 py-3 border-b border-background/40">
          <div className="flex items-center justify-between gap-2 mb-2 flex-wrap">
            <p className="text-xs font-bold uppercase tracking-widest text-primary-foreground/70">Share with allies</p>
            {allies.length > 1 && (
              <button
                type="button"
                className="text-xs underline text-primary-foreground/70 hover:text-primary-foreground"
                onClick={() =>
                  setDirectGuildIds(directGuildIds.length === allies.length ? [] : allies.map((a) => a.guild.guildId))
                }
              >
                {directGuildIds.length === allies.length ? 'Clear all' : 'Select all'}
              </button>
            )}
          </div>
          {shareableQuery.isLoading ? (
            <p className="text-sm text-primary-foreground/60 italic">Loading your allies…</p>
          ) : shareableQuery.isError ? (
            <p className="text-sm text-primary-foreground/60 italic">
              Couldn't load your allies. Close and reopen this to try again.
            </p>
          ) : allies.length === 0 ? (
            <p className="text-sm text-primary-foreground/70">
              You have no allies yet. Events can only be shared with allies:{' '}
              <Link to={`/dashboard/servers/${guildId}/settings/allies`} className="underline">
                add them on the Allies page
              </Link>
              .
            </p>
          ) : (
            <>
              <div className="flex flex-wrap gap-2">
                {allies.map((a) => {
                  const selected = directGuildIds.includes(a.guild.guildId);
                  return (
                    <button
                      key={a.guild.guildId}
                      type="button"
                      aria-pressed={selected}
                      onClick={() =>
                        setDirectGuildIds((prev) =>
                          selected ? prev.filter((id) => id !== a.guild.guildId) : [...prev, a.guild.guildId],
                        )
                      }
                      title={
                        a.postsAutomatically
                          ? 'Posts your events in their server straight away'
                          : 'Their officers accept or decline each event'
                      }
                      className={`inline-flex items-center gap-1 text-xs border rounded px-2 py-0.5 transition-colors ${
                        selected
                          ? 'bg-primary-foreground text-primary border-primary-foreground font-semibold'
                          : 'bg-primary-foreground/5 text-primary-foreground/70 border-primary-foreground/30 hover:border-primary-foreground hover:text-primary-foreground'
                      }`}
                    >
                      {selected && <Check className="h-3 w-3" />}
                      {a.guild.name}
                      {a.guild.allianceTag && <span className="opacity-60">[{a.guild.allianceTag}]</span>}
                      {a.postsAutomatically && <span className="opacity-60">· auto</span>}
                    </button>
                  );
                })}
              </div>
              <p className="text-xs text-primary-foreground/60 mt-2">
                Allies marked auto post your events in their server straight away; the others' officers accept or
                decline each one.
              </p>
            </>
          )}
        </div>
      )}

      {/* Templates panel */}
      {showTemplates && (
        <TemplatesPanel guildId={guildId} onSelect={applyTemplate} onClose={() => setShowTemplates(false)} />
      )}

      {formError && (
        <div className="px-5 py-3 text-sm text-destructive bg-destructive/10 border-b border-background/40">
          {formError}
        </div>
      )}

      {/* Event Name */}
      <div className={rowCls}>
        <span className={labelCls}>Event Name *</span>
        <div className="flex-1">
          <input
            className={inputCls}
            value={name}
            required
            placeholder="Raid Night"
            onChange={(e) => {
              setName(e.target.value);
              setFormError(null);
            }}
          />
        </div>
      </div>

      {/* Description */}
      <div className={rowCls}>
        <span className={labelCls}>Description *</span>
        <div className="flex-1">
          <textarea
            className={`${inputCls} resize-none`}
            rows={3}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder="Details about this event…"
          />
        </div>
      </div>

      {/* Muster Point */}
      <div className={rowCls}>
        <span className={labelCls}>
          Muster Point *
          <span className="block text-[10px] opacity-50 normal-case tracking-normal mt-0.5">Discord Location</span>
        </span>
        <div className="flex-1">
          <input
            className={inputCls}
            value={musterPoint}
            onChange={(e) => setMusterPoint(e.target.value)}
            placeholder="Main Gate, Zone 7, etc."
          />
        </div>
      </div>

      {/* Start + Duration */}
      <div className={rowCls}>
        <span className={labelCls}>Start *</span>
        <div className="flex flex-1 flex-wrap gap-2">
          <input
            type="date"
            className={`${inputCls} min-w-0 flex-1 basis-40`}
            value={startDate}
            required
            onChange={(e) => {
              setStartDate(e.target.value);
              setFormError(null);
            }}
          />
          <input
            type="time"
            className="w-36 shrink-0 rounded-md bg-primary text-primary-foreground placeholder:text-primary-foreground/50 px-3 py-2 text-lg border-2 border-primary-foreground/20 focus:outline-none focus:ring-2 focus:ring-primary-foreground/40"
            value={startTime}
            required
            onChange={(e) => {
              setStartTime(e.target.value);
              setFormError(null);
            }}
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

      {/* Recurrence */}
      <div className={rowCls}>
        <span className={labelCls}>
          Recurrence
          <span className="block text-[10px] opacity-50 normal-case tracking-normal mt-0.5">auto-schedules next</span>
        </span>
        <div className="flex-1 space-y-1.5">
          <select className={inputCls} value={recurType} onChange={(e) => setRecurType(e.target.value)}>
            <option value="">One-time event</option>
            {recurOptions.map((o) => (
              <option key={o.type} value={o.type}>
                {o.label}
              </option>
            ))}
          </select>
          {recurPreview.length > 0 && (
            <p className="text-xs text-muted-foreground">
              Next:{' '}
              {recurPreview
                .map((d) =>
                  d.toLocaleString(undefined, {
                    weekday: 'short',
                    month: 'short',
                    day: 'numeric',
                    hour: 'numeric',
                    minute: '2-digit',
                  }),
                )
                .join(' · ')}
            </p>
          )}
          {isRecurType(recurType) && !startPreview && (
            <p className="text-xs text-muted-foreground">Pick a start date and time to see the next dates.</p>
          )}
        </div>
      </div>

      {/* Roles */}
      <div className={rowCls}>
        <span className={labelCls}>Roles *</span>
        <div className="flex-1 space-y-2">
          {(() => {
            const host = shareableQuery.data?.host;
            const directOptions: { guildId: string; label: string }[] =
              directInviteEnabled && directGuildIds.length > 0 && host
                ? [
                    { guildId: host.guildId, label: `${host.name} (You)` },
                    ...allies
                      .filter((a) => directGuildIds.includes(a.guild.guildId))
                      .map((a) => ({ guildId: a.guild.guildId, label: a.guild.name })),
                  ]
                : [];
            const guildOptions = directOptions.length > 0 ? directOptions : undefined;
            return roles.map((role, i) => (
              <RoleRow
                key={i}
                role={role}
                inputRef={(el) => {
                  roleInputRefs.current[i] = el;
                }}
                onChange={(r) => setRoles((prev) => prev.map((x, idx) => (idx === i ? r : x)))}
                onRemove={() => setRoles((prev) => prev.filter((_, idx) => idx !== i))}
                onEnter={addRoleAndFocus}
                guildOptions={guildOptions}
              />
            ));
          })()}
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="gap-1 bg-primary text-primary-foreground hover:bg-accent hover:text-accent-foreground"
            onClick={addRoleAndFocus}
          >
            <Plus className="h-3.5 w-3.5" />
            Add Role
          </Button>
        </div>
      </div>

      {/* Voice Channels */}
      <div className={rowCls}>
        <span className={labelCls}>
          Voice Channels
          <span className="block text-[10px] opacity-50 normal-case tracking-normal mt-0.5">30 min before start</span>
        </span>
        <div className="flex-1 space-y-2">
          {vcNames.map((vc, i) => (
            <VcRow
              key={i}
              name={vc}
              inputRef={(el) => {
                vcInputRefs.current[i] = el;
              }}
              onChange={(v) => setVcNames((prev) => prev.map((x, idx) => (idx === i ? v : x)))}
              onRemove={() => setVcNames((prev) => prev.filter((_, idx) => idx !== i))}
              onEnter={addVcAndFocus}
            />
          ))}
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="gap-1 bg-primary text-primary-foreground hover:bg-accent hover:text-accent-foreground"
            onClick={addVcAndFocus}
          >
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

      {/* Image */}
      <div className={rowCls}>
        <span className={labelCls}>Event Image</span>
        <div className="flex-1 space-y-2">
          <div className="flex items-center gap-3">
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="gap-1 bg-primary text-primary-foreground hover:bg-accent hover:text-accent-foreground"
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
              className="h-20 w-auto rounded-md border border-background/40 object-cover"
            />
          )}
          {imageLibrary.length > 0 && (
            <div className="space-y-1.5">
              <p className="text-xs text-primary-foreground/60">Or select from your server library:</p>
              <div className="grid grid-cols-6 gap-1.5">
                {imageLibrary.map((img) => (
                  <button
                    key={img.id}
                    type="button"
                    onClick={() => setSelectedImageUrl(img.url)}
                    className={`relative rounded overflow-hidden border-2 transition-colors ${
                      selectedImageUrl === img.url
                        ? 'border-primary-foreground'
                        : 'border-transparent hover:border-background/60'
                    }`}
                  >
                    <img src={`${API_BASE}${img.url}`} alt={img.filename} className="h-12 w-full object-cover" />
                    {selectedImageUrl === img.url && (
                      <div className="absolute inset-0 bg-background/30 flex items-center justify-center">
                        <Check className="h-4 w-4 text-primary-foreground" />
                      </div>
                    )}
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Poll */}
      {pollEnabled && (
        <div className={rowCls}>
          <span className={labelCls}>Poll</span>
          <div className="flex-1 space-y-3">
            <input
              className={inputCls}
              placeholder="Poll question (e.g. Which role will you play?)"
              value={pollQuestion}
              onChange={(e) => setPollQuestion(e.target.value)}
              maxLength={300}
            />
            <div className="space-y-2">
              {pollOptions.map((opt, i) => (
                <div key={i} className="flex gap-2 items-center">
                  <input
                    className={inputCls}
                    placeholder={`Option ${i + 1}`}
                    value={opt}
                    onChange={(e) => setPollOptions((prev) => prev.map((x, idx) => (idx === i ? e.target.value : x)))}
                    maxLength={55}
                  />
                  {pollOptions.length > 2 && (
                    <button
                      type="button"
                      onClick={() => setPollOptions((prev) => prev.filter((_, idx) => idx !== i))}
                      className="text-primary-foreground/60 hover:text-destructive transition-colors"
                    >
                      <Trash2 className="h-4 w-4" />
                    </button>
                  )}
                </div>
              ))}
              {pollOptions.length < 10 && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="gap-1 bg-primary text-primary-foreground hover:bg-accent hover:text-accent-foreground"
                  onClick={() => setPollOptions((prev) => [...prev, ''])}
                >
                  <Plus className="h-3.5 w-3.5" />
                  Add Option
                </Button>
              )}
            </div>
            <div className="flex items-center gap-3">
              <span className="text-sm text-primary-foreground/80 shrink-0">Duration</span>
              <select
                className={inputCls}
                value={pollDuration}
                onChange={(e) => setPollDuration(Number(e.target.value))}
              >
                <option value={1}>1 hour</option>
                <option value={4}>4 hours</option>
                <option value={8}>8 hours</option>
                <option value={24}>24 hours</option>
                <option value={48}>48 hours</option>
                <option value={72}>72 hours</option>
              </select>
            </div>
            <label className="flex items-center gap-3 cursor-pointer">
              <button
                type="button"
                role="switch"
                aria-checked={pollMultiselect}
                onClick={() => setPollMultiselect((v) => !v)}
                className={`relative inline-flex h-5 w-9 shrink-0 rounded-full border-2 border-transparent transition-colors focus:outline-none focus:ring-2 focus:ring-primary-foreground/40 ${
                  pollMultiselect ? 'bg-primary-foreground' : 'bg-primary-foreground/20'
                }`}
              >
                <span
                  className={`pointer-events-none inline-block h-4 w-4 rounded-full bg-primary shadow-sm transition-transform ${
                    pollMultiselect ? 'translate-x-4' : 'translate-x-0'
                  }`}
                />
              </button>
              <span className="text-sm text-primary-foreground/90">Allow multiple selections</span>
            </label>
          </div>
        </div>
      )}

      {chosenTemplate?.hasBriefing && chosenTemplate.id === fromTemplateId && (
        <p className="bg-primary px-5 pt-3 text-sm text-primary-foreground/80">
          The “{chosenTemplate.name}” template has a briefing: it's added to this event as an unpublished draft for you
          to adjust and publish.
        </p>
      )}

      {/* Actions */}
      <div className="flex justify-end gap-2 bg-primary px-5 py-4">
        <Button
          type="button"
          variant="outline"
          className="bg-primary text-primary-foreground hover:bg-accent hover:text-accent-foreground"
          onClick={onCancel}
        >
          Cancel
        </Button>
        <Button
          type="submit"
          className="bg-primary text-primary-foreground hover:bg-accent hover:text-accent-foreground"
          disabled={isPending || uploadMutation.isPending}
        >
          {isPending ? 'Creating…' : repeatSource ? 'Create Repeat Event' : 'Create Event'}
        </Button>
      </div>
    </form>
  );
}
