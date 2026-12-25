import { Controller, Get, NotFoundException, Query, Res } from '@nestjs/common';
import * as path from 'path';
import type { Response } from 'express';
import { Public } from '../auth/decorators/public.decorator';
import { StorageService } from './storage.service';

/** Private files kept on local disk. The signature in the link is the permission. */
@Controller('api/v1/files')
export class FilesController {
  constructor(private readonly storage: StorageService) {}

  @Public()
  @Get()
  download(
    @Query('path') r2Path: string,
    @Query('expires') expires: string,
    @Query('signature') signature: string,
    @Res() res: Response,
  ) {
    const file = this.storage.resolveSignedPath(r2Path, expires, signature);
    if (!file) {
      throw new NotFoundException(
        'Tautan berkas tidak berlaku atau sudah kedaluwarsa',
      );
    }
    // Always a download: an uploaded file must never run as a page on this domain.
    res.setHeader('Cache-Control', 'private, no-store');
    res.download(file, path.basename(file));
  }
}
