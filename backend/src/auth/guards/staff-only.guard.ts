import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';

/**
 * Refuses customers. It is a guard and not a check inside the handler, because
 * CacheInterceptor answers from the cache without ever running the handler.
 */
@Injectable()
export class StaffOnlyGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const role = context
      .switchToHttp()
      .getRequest<{ user?: { role?: string } }>().user?.role;
    if (!role || role.toLowerCase() === 'customer') {
      throw new ForbiddenException(
        'Akses ditolak: Metrik eksekutif dan operasional hanya untuk staf internal',
      );
    }
    return true;
  }
}
