import type { Request, Response } from 'express';

let cachedApp: ((req: Request, res: Response) => unknown) | undefined;

export default async function handler(req: Request, res: Response) {
  if (!cachedApp) {
    const mod = await import('../server/dist/index.js');
    cachedApp = mod.app;
  }
  return cachedApp(req, res);
}
