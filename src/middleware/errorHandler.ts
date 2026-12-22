import { Request, Response, NextFunction } from 'express';
import { errorHandler as handleError } from './errorHandler.middleware';

export function errorHandler(err: unknown, req: Request, res: Response, next: NextFunction): void {
  handleError(err, req, res, next, true);
}
