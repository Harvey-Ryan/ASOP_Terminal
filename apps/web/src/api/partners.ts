// Partner API (v1.80.0), the host server's side: partners, their keys (shown
// once, when made) and webhook (the secret shown once), their calls, which
// partners see an event, and the partners' proposals.
import type {
  ApiResponse,
  EventPartnerStateDto,
  HostProposalDto,
  PartnerAdminDto,
  PartnerCallDto,
  PartnerKeyAdminDto,
  PartnerScope,
  PartnerWebhookAdminDto,
} from '@dem/shared';
import { api } from './client';

const data = <T>(r: ApiResponse<T>): T => {
  if (r.data === undefined) throw new Error('Missing data in API response');
  return r.data;
};

export interface PartnerInputBody {
  name?: string;
  tag?: string;
  discordGuildId?: string | null;
  shareMode?: 'auto' | 'pick';
  status?: 'active' | 'suspended';
}

export const partnersApi = {
  list: (guildId: string) =>
    api.get<ApiResponse<{ partners: PartnerAdminDto[] }>>(`/guilds/${guildId}/partners`).then((r) => data(r).partners),
  create: (guildId: string, body: PartnerInputBody) =>
    api.post<ApiResponse<PartnerAdminDto>>(`/guilds/${guildId}/partners`, body).then(data),
  update: (guildId: string, partnerId: string, body: PartnerInputBody) =>
    api.patch<ApiResponse<PartnerAdminDto>>(`/guilds/${guildId}/partners/${partnerId}`, body).then(data),
  remove: (guildId: string, partnerId: string) =>
    api.delete<ApiResponse<{ removedSignups: number }>>(`/guilds/${guildId}/partners/${partnerId}`).then(data),

  createKey: (
    guildId: string,
    partnerId: string,
    body: { label: string; scopes: PartnerScope[]; expiresInDays?: number },
  ) =>
    api
      .post<ApiResponse<PartnerKeyAdminDto & { key: string }>>(`/guilds/${guildId}/partners/${partnerId}/keys`, body)
      .then(data),
  revokeKey: (guildId: string, partnerId: string, keyId: string) =>
    api.delete<ApiResponse>(`/guilds/${guildId}/partners/${partnerId}/keys/${keyId}`),

  setWebhook: (guildId: string, partnerId: string, url: string) =>
    api
      .put<ApiResponse<PartnerWebhookAdminDto & { secret: string }>>(
        `/guilds/${guildId}/partners/${partnerId}/webhook`,
        {
          url,
        },
      )
      .then(data),
  switchWebhook: (guildId: string, partnerId: string, active: boolean) =>
    api
      .patch<ApiResponse<PartnerWebhookAdminDto>>(`/guilds/${guildId}/partners/${partnerId}/webhook`, { active })
      .then(data),
  removeWebhook: (guildId: string, partnerId: string) =>
    api.delete<ApiResponse>(`/guilds/${guildId}/partners/${partnerId}/webhook`),

  calls: (guildId: string, partnerId: string) =>
    api
      .get<ApiResponse<{ calls: PartnerCallDto[] }>>(`/guilds/${guildId}/partners/${partnerId}/calls`)
      .then((r) => data(r).calls),

  forEvent: (guildId: string, eventId: string) =>
    api
      .get<ApiResponse<{ partners: EventPartnerStateDto[] }>>(`/guilds/${guildId}/events/${eventId}/partners`)
      .then((r) => data(r).partners),
  share: (guildId: string, eventId: string, partnerId: string) =>
    api.put<ApiResponse>(`/guilds/${guildId}/events/${eventId}/partners/${partnerId}`),
  unshare: (guildId: string, eventId: string, partnerId: string) =>
    api
      .delete<ApiResponse<{ removedSignups: number }>>(`/guilds/${guildId}/events/${eventId}/partners/${partnerId}`)
      .then(data),

  proposals: (guildId: string, status?: 'pending' | 'approved' | 'rejected') =>
    api
      .get<ApiResponse<{ proposals: HostProposalDto[] }>>(
        `/guilds/${guildId}/partner-proposals${status ? `?status=${status}` : ''}`,
      )
      .then((r) => data(r).proposals),
  approve: (guildId: string, proposalId: string) =>
    api.post<ApiResponse<HostProposalDto>>(`/guilds/${guildId}/partner-proposals/${proposalId}/approve`, {}).then(data),
  reject: (guildId: string, proposalId: string, reason: string | null) =>
    api
      .post<ApiResponse<HostProposalDto>>(`/guilds/${guildId}/partner-proposals/${proposalId}/reject`, { reason })
      .then(data),
};
