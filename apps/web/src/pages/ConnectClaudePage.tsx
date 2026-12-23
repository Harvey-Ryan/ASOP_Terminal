// Claude connector (v1.83.0): /dashboard/connect/claude?request=… Claude sends
// people here to approve connecting it to their ASOP account.
import { useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { ClaudeConnectionsCard } from '@/components/ClaudeConnectionsCard';
import { ApiError } from '@/api/client';
import { connectorApi } from '@/api/connector';
import { useAuth } from '@/hooks/useAuth';

const words = (e: unknown) => (e instanceof ApiError ? e.message : 'Something went wrong. Try again.');

function Request({ request }: { request: string }) {
  const { user } = useAuth();
  const [leaving, setLeaving] = useState(false);
  const pending = useQuery({
    queryKey: ['claude-request', request],
    queryFn: () => connectorApi.pending(request),
    enabled: !leaving,
    retry: false,
    refetchOnWindowFocus: false,
    meta: { quietErrors: true },
  });
  const answer = useMutation({
    meta: { quietErrors: true },
    mutationFn: (approve: boolean) => connectorApi.answer(request, approve),
    onMutate: () => setLeaving(true),
    onSuccess: ({ url }) => window.location.assign(url),
    onError: () => setLeaving(false),
  });
  const p = pending.data;

  if (pending.isLoading) return <p className="text-sm text-muted-foreground">Checking the request…</p>;
  if (!p)
    return (
      <p role="alert" className="text-sm text-red-400">
        {words(pending.error)}
      </p>
    );
  return (
    <div className="space-y-4 text-sm">
      <p>
        Claude is asking to connect to ASOP as <span className="font-medium">{user?.globalName ?? user?.username}</span>
        . Only approve this if you just started it from Claude yourself.
      </p>
      {p.servers.length ? (
        <>
          <div>
            <p className="font-medium">In {p.servers.join(', ')}, it can:</p>
            <ul className="mt-1 list-disc space-y-1 pl-5 text-muted-foreground">
              <li>See upcoming events, templates, briefings and the image library</li>
              <li>Save draft briefings, replacing a draft only when told to</li>
              <li>Add event templates and pictures</li>
            </ul>
          </div>
          <p className="text-muted-foreground">
            It can&apos;t publish or delete anything, post to Discord, or change sign-ups, loot or settings. What it
            reads goes to Claude, including names typed into briefings.
          </p>
        </>
      ) : (
        <p role="alert" className="text-amber-500">
          You can&apos;t write briefings in any server this is switched on for, so there is nothing to connect.
        </p>
      )}
      {answer.isError && (
        <p role="alert" className="text-red-400">
          {words(answer.error)}
        </p>
      )}
      <div className="flex gap-2">
        <Button disabled={leaving || !p.servers.length} onClick={() => answer.mutate(true)}>
          Connect Claude
        </Button>
        <Button variant="outline" disabled={leaving} onClick={() => answer.mutate(false)}>
          Cancel
        </Button>
      </div>
      <p className="text-xs text-muted-foreground">
        You&apos;ll go back to {p.returnsTo}. You can disconnect it here or on the Desktop apps page at any time.
      </p>
    </div>
  );
}

export function ConnectClaudePage() {
  const [params] = useSearchParams();
  const request = params.get('request');
  return (
    <div className="max-w-2xl space-y-4">
      <h1 className="text-2xl font-bold tracking-tight">Connect Claude</h1>
      <Card>
        <CardContent className="pt-6">
          {request ? (
            <Request request={request} />
          ) : (
            <p className="text-sm text-muted-foreground">
              To connect Claude, add ASOP as a custom connector in Claude&apos;s settings with this address:{' '}
              <code className="break-all">{window.location.origin}/api/mcp</code>
            </p>
          )}
        </CardContent>
      </Card>
      <ClaudeConnectionsCard />
    </div>
  );
}
