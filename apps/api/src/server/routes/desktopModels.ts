// Toad Uplink's 3D models (v1.78.0), under /api/desktop (token sign-in), built
// in lib/desktopModels.ts (docs/features/desktop/models.md). Off unless
// DESKTOP_MODELS=on and the bucket is set: then 404 { code: 'not_enabled' },
// before any sign-in check. Never logs which model was asked for.

import { Router, type NextFunction, type Request, type Response } from 'express';
import {
  desktopModelsOn,
  type ApiResponse,
  type DesktopModelLinkDto,
  type DesktopModelListWrittenDto,
  type DesktopModelUploadsDto,
  type DesktopModelsDto,
} from '@dem/shared';
import { requireDesktopToken } from '../../lib/desktopAuth.js';
import {
  ModelError,
  desktopModelLink,
  desktopModelUploads,
  desktopModelsFor,
  writeModelList,
} from '../../lib/desktopModels.js';

export const desktopModelsRouter = Router();

type Coded = ApiResponse & { code?: string };

function flagOn(_req: Request, res: Response, next: NextFunction): void {
  if (!desktopModelsOn(process.env)) {
    res.status(404).json({ success: false, error: 'Not enabled', code: 'not_enabled' } satisfies Coded);
    return;
  }
  next();
}

const failed = (res: Response, where: string, err: unknown) => {
  if (err instanceof ModelError) {
    res.status(err.status).json({ success: false, error: err.message, code: err.code } satisfies Coded);
    return;
  }
  console.error(`[${where}] error:`, err);
  res.status(500).json({ success: false, error: 'Internal server error' } satisfies ApiResponse);
};

desktopModelsRouter.get('/models', flagOn, requireDesktopToken('models:read'), async (req: Request, res: Response) => {
  try {
    const data = await desktopModelsFor(req.desktop!.tokenId);
    res.set('Cache-Control', 'no-store');
    res.json({ success: true, data } satisfies ApiResponse<DesktopModelsDto>);
  } catch (err) {
    failed(res, 'GET desktop/models', err);
  }
});

desktopModelsRouter.get(
  '/models/:kind/:name',
  flagOn,
  requireDesktopToken('models:read'),
  (req: Request, res: Response) => {
    try {
      const data = desktopModelLink(req.desktop!.tokenId, String(req.params.kind), String(req.params.name));
      res.set('Cache-Control', 'no-store');
      res.json({ success: true, data } satisfies ApiResponse<DesktopModelLinkDto>);
    } catch (err) {
      failed(res, 'GET desktop/models/:kind/:name', err);
    }
  },
);

// v1.79.0: the uploaders (MODELS_UPLOADERS, platform admins) put Toad's files in.
desktopModelsRouter.post(
  '/models/uploads',
  flagOn,
  requireDesktopToken('models:write'),
  (req: Request, res: Response) => {
    try {
      const d = req.desktop!;
      const data = desktopModelUploads(d.tokenId, d.discordId, req.body);
      res.set('Cache-Control', 'no-store');
      res.json({ success: true, data } satisfies ApiResponse<DesktopModelUploadsDto>);
    } catch (err) {
      failed(res, 'POST desktop/models/uploads', err);
    }
  },
);

desktopModelsRouter.put(
  '/models/list',
  flagOn,
  requireDesktopToken('models:write'),
  async (req: Request, res: Response) => {
    try {
      const d = req.desktop!;
      const data = await writeModelList(d.tokenId, { discordId: d.discordId, username: d.username }, req.body);
      res.json({ success: true, data } satisfies ApiResponse<DesktopModelListWrittenDto>);
    } catch (err) {
      failed(res, 'PUT desktop/models/list', err);
    }
  },
);
