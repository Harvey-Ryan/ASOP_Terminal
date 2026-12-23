// Claude connector (v1.83.0): the Claudes connected as you, with Disconnect.
// Shows nothing while there are none (or the connector is switched off).
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { PlugZap } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { connectorApi } from '@/api/connector';

const when = (iso: string) => new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });

export function ClaudeConnectionsCard() {
  const qc = useQueryClient();
  const { data } = useQuery({
    queryKey: ['claude-connections'],
    queryFn: connectorApi.list,
    retry: false,
    meta: { quietErrors: true },
  });
  const disconnect = useMutation({
    mutationFn: connectorApi.disconnect,
    onSuccess: () => qc.invalidateQueries({ queryKey: ['claude-connections'] }),
  });
  if (!data?.length) return null;
  return (
    <Card>
      <CardHeader className="pb-1">
        <CardTitle className="flex items-center gap-2 text-sm font-semibold uppercase tracking-wide text-muted-foreground">
          <PlugZap className="h-4 w-4" aria-hidden />
          Claude
        </CardTitle>
      </CardHeader>
      <CardContent className="divide-y divide-border pt-0">
        {data.map((c) => (
          <div key={c.id} className="flex items-center justify-between gap-4 py-3">
            <div className="min-w-0 flex-1">
              <p className="text-sm font-medium">Claude can draft briefings as you</p>
              <p className="text-xs text-muted-foreground">
                Connected {when(c.createdAt)} · last used {when(c.lastUsedAt)}
              </p>
            </div>
            <Button
              size="sm"
              variant="outline"
              className="h-7"
              disabled={disconnect.isPending}
              onClick={() => disconnect.mutate(c.id)}
            >
              Disconnect
            </Button>
          </div>
        ))}
      </CardContent>
    </Card>
  );
}
