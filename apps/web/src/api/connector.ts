import { api } from './client';
import type { ApiResponse, ConnectorGrantDto, ConnectorPendingDto } from '@dem/shared';

const data = <T>(r: ApiResponse<T>) => r.data as T;

/** Claude connector (v1.83.0): the website's side of connecting Claude. */
export const connectorApi = {
  list: () => api.get<ApiResponse<ConnectorGrantDto[]>>('/me/connector').then(data),
  disconnect: (id: string) => api.delete<ApiResponse>(`/me/connector/${encodeURIComponent(id)}`),
  pending: (request: string) =>
    api.get<ApiResponse<ConnectorPendingDto>>(`/me/connector/pending/${encodeURIComponent(request)}`).then(data),
  answer: (request: string, approve: boolean) =>
    api.post<ApiResponse<{ url: string }>>('/me/connector/answer', { request, approve }).then(data),
};
