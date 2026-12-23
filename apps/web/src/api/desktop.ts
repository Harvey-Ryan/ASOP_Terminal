import { api } from './client';
import type { ApiResponse, DesktopActionDto, DesktopDeviceDto, PendingDeviceDto } from '@dem/shared';

const data = <T>(r: ApiResponse<T>) => r.data as T;

export interface OverlayPrefs {
  overlayEventStarting: boolean;
  overlayTradeRequest: boolean;
  overlayLootOpen: boolean;
}

/** Desktop link (v1.66.0): the website's side of signing in desktop apps. */
export const desktopApi = {
  devices: () => api.get<ApiResponse<DesktopDeviceDto[]>>('/me/devices').then(data),
  revoke: (id: string) => api.delete<ApiResponse>(`/me/devices/${encodeURIComponent(id)}`),
  pending: (code: string) =>
    api.get<ApiResponse<PendingDeviceDto>>(`/me/devices/pending/${encodeURIComponent(code)}`).then(data),
  answer: (userCode: string, approve: boolean) => api.post<ApiResponse>('/me/devices/approve', { userCode, approve }),
  sharing: () =>
    api.get<ApiResponse<{ hiddenGuildIds: string[]; ownedCount: number }>>('/me/blueprint-sharing').then(data),
  setSharing: (hiddenGuildIds: string[]) => api.put<ApiResponse>('/me/blueprint-sharing', { hiddenGuildIds }),
  overlayPrefs: () => api.get<ApiResponse<OverlayPrefs>>('/me/overlay-prefs').then(data),
  setOverlayPrefs: (p: Partial<OverlayPrefs>) => api.put<ApiResponse>('/me/overlay-prefs', p),
  actions: () => api.get<ApiResponse<DesktopActionDto[]>>('/me/desktop-actions').then(data),
};
