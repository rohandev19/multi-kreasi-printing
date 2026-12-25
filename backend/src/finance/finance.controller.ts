import {
  Controller,
  Get,
  Post,
  Patch,
  Param,
  Body,
  Query,
  UseGuards,
  Req,
  NotFoundException,
  ForbiddenException,
  UseInterceptors,
} from '@nestjs/common';
import { Prisma, InvoiceStatus } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RequirePermissions } from '../auth/decorators/permissions.decorator';
import { RecordPaymentDto, InvoiceFilterDto } from './dto/finance.dto';
import { RecordPaymentUseCase } from './use-cases/record-payment.usecase';
import { SendInvoiceUseCase } from './use-cases/send-invoice.usecase';
import { StorageService } from '../storage/storage.service';
import { CalculateOutstandingBalanceUseCase } from './use-cases/calculate-outstanding-balance.usecase';
import { GenerateInvoiceUseCase } from './use-cases/generate-invoice.usecase';
import { GetArAgingReportUseCase } from './use-cases/get-ar-aging-report.usecase';
import { IdempotencyInterceptor } from '../common/interceptors/idempotency.interceptor';
import type { Request } from 'express';

export interface AuthenticatedUser {
  sub: string;
  role: string;
  email: string;
  userId?: string;
}

export interface AuthenticatedRequest extends Request {
  user: AuthenticatedUser;
}
@Controller('api/v1/invoices')
@UseGuards(JwtAuthGuard)
export class FinanceController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly recordPaymentUseCase: RecordPaymentUseCase,
    private readonly sendInvoiceUseCase: SendInvoiceUseCase,
    private readonly calculateOutstandingBalanceUseCase: CalculateOutstandingBalanceUseCase,
    private readonly generateInvoiceUseCase: GenerateInvoiceUseCase,
    private readonly getArAgingReportUseCase: GetArAgingReportUseCase,
    private readonly storageService: StorageService,
  ) {}

  /** The companies this customer account belongs to: as a member, or by the email it signed up with. */
  private ownedBy(
    user: AuthenticatedRequest['user'],
  ): Prisma.CustomerWhereInput {
    const userId = user.userId || user.sub;
    return {
      OR: [
        { members: { some: { id: userId } } },
        ...(user.email ? [{ email: user.email }] : []),
      ],
    };
  }

  @Get()
  @RequirePermissions({ action: 'read', subject: 'Invoice' })
  async getInvoices(
    @Query() filters: InvoiceFilterDto,
    @Req() req: AuthenticatedRequest,
  ) {
    const user = req.user;

    const where: Prisma.InvoiceWhereInput = {};
    if (filters.status) where.status = filters.status as InvoiceStatus;

    // Customers can only see their own company's invoices
    if (user.role === 'Customer') {
      where.customer = this.ownedBy(user);
    } else if (filters.customerId) {
      where.customerId = filters.customerId;
    }

    const page = parseInt(req.query.page as string) || 1;
    const limit = parseInt(req.query.limit as string) || 50;
    const skip = (page - 1) * limit;

    const [total, data] = await Promise.all([
      this.prisma.invoice.count({ where }),
      this.prisma.invoice.findMany({
        where,
        include: {
          customer: {
            select: { id: true, companyName: true, email: true },
          },
        },
        orderBy: { createdAt: 'desc' },
        take: limit,
        skip,
      }),
    ]);

    return {
      data,
      meta: { total, page, limit, totalPages: Math.ceil(total / limit) },
    };
  }

  @Get('ar-aging')
  @RequirePermissions({ action: 'manage', subject: 'Invoice' })
  async getArAgingReport(
    @Query('referenceDate') referenceDate?: string,
    @Req() req?: AuthenticatedRequest,
  ) {
    if (req?.user?.role === 'Customer') {
      throw new ForbiddenException(
        'Akses ditolak: Laporan AR Aging hanya untuk staf keuangan dan manajemen',
      );
    }
    const refDate = referenceDate ? new Date(referenceDate) : new Date();
    return this.getArAgingReportUseCase.execute(refDate);
  }

  @Get(':id')
  @RequirePermissions({ action: 'read', subject: 'Invoice' })
  async getInvoice(@Param('id') id: string, @Req() req: AuthenticatedRequest) {
    const user = req.user;

    const whereClause: Prisma.InvoiceWhereInput = { id };
    if (user.role === 'Customer') {
      whereClause.customer = this.ownedBy(user);
    }

    const invoice = await this.prisma.invoice.findFirst({
      where: whereClause,
      include: { payments: true },
    });

    if (!invoice) throw new NotFoundException('Invoice not found');

    const outstandingInfo =
      await this.calculateOutstandingBalanceUseCase.execute(id);

    return {
      ...invoice,
      outstandingBalance: outstandingInfo.outstandingBalance,
    };
  }

  @Post(':id/payment')
  @UseInterceptors(IdempotencyInterceptor)
  @RequirePermissions({ action: 'manage', subject: 'Payment' })
  async recordPayment(
    @Param('id') id: string,
    @Body() dto: RecordPaymentDto,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.recordPaymentUseCase.execute(
      id,
      dto.amount,
      dto.paymentMethod,
      dto.referenceNumber,
      req.user.userId || req.user.sub,
    );
  }

  @Get(':id/pdf')
  @RequirePermissions({ action: 'read', subject: 'Invoice' })
  async getInvoicePdf(
    @Param('id') id: string,
    @Req() req: AuthenticatedRequest,
  ) {
    const user = req.user;

    const whereClause: Prisma.InvoiceWhereInput = { id };
    if (user.role === 'Customer') {
      whereClause.customer = this.ownedBy(user);
    }

    const invoice = await this.prisma.invoice.findFirst({
      where: whereClause,
    });

    if (!invoice) throw new NotFoundException('Invoice not found');

    if (!invoice.pdfUrl) {
      return { message: 'PDF not generated yet' };
    }

    const presignedUrl = await this.storageService.getSignedUrl(
      `invoices/${invoice.invoiceNumber}.pdf`,
    );
    return { url: presignedUrl };
  }

  @Post(':id/send')
  @RequirePermissions({ action: 'manage', subject: 'Invoice' })
  async sendInvoice(@Param('id') id: string, @Req() req: AuthenticatedRequest) {
    return this.sendInvoiceUseCase.execute(id, req.user.userId || req.user.sub);
  }

  @Post()
  @RequirePermissions({ action: 'manage', subject: 'Invoice' })
  async createInvoice(@Body('orderId') orderId: string) {
    if (!orderId) throw new NotFoundException('orderId is required');
    await this.generateInvoiceUseCase.execute(orderId);
    return { success: true };
  }

  @Patch(':id/cancel')
  @RequirePermissions({ action: 'manage', subject: 'Invoice' })
  async cancelInvoice(@Param('id') id: string) {
    const invoice = await this.prisma.invoice.update({
      where: { id },
      data: { status: 'Cancelled' }, // Need to ensure InvoiceStatus.Cancelled matches string
    });
    return invoice;
  }
}
