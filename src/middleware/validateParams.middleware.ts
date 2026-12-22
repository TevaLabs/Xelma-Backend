import { Request, Response, NextFunction } from 'express';
import { ZodSchema } from 'zod';

export function validateParams(schema: ZodSchema) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const parsed = schema.safeParse(req.params);
    if (!parsed.success) {
      res.status(400).json({
        success: false,
        error: 'Validation Error',
        details: parsed.error.flatten().fieldErrors,
      });
      return;
    }
    next();
  };
}
