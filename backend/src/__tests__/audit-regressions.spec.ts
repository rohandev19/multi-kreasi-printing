import 'reflect-metadata';
import { createHmac } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  BadRequestException,
  ForbiddenException,
  UnauthorizedException,
  type ExecutionContext,
} from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StaffOnlyGuard } from '../auth/guards/staff-only.guard';
import { GuestCartItemDto } from '../cart/dto/guest-cart-item.dto';
import { UpdateCartItemDto } from '../cart/dto/update-cart-item.dto';
import { CustomersController } from '../customers/customers.controller';
import { DashboardController } from '../dashboard/dashboard.controller';
import { FinanceController } from '../finance/finance.controller';
import { PaymentWebhookUseCase } from '../finance/use-cases/payment-webhook.usecase';
import { WebhooksController } from '../finance/webhooks.controller';
import { NotificationsController } from '../notifications/notifications.controller';
import { CustomerOrdersController } from '../orders/customer-orders.controller';
import { assertMayDecideProof } from '../orders/domain/proof-decision';
import { CreateOrderDto } from '../orders/dto/create-order.dto';
import { OrdersController } from '../orders/orders.controller';
import { ApproveProofUseCase } from '../orders/use-cases/approve-proof.usecase';
import { BulkUpdateOrderStatusUseCase } from '../orders/use-cases/bulk-update-order-status.usecase';
import { CreateOrderUseCase } from '../orders/use-cases/create-order.usecase';
import { RejectProofUseCase } from '../orders/use-cases/reject-proof.usecase';
import { UpdateOrderStatusUseCase } from '../orders/use-cases/update-order-status.usecase';
import { UpdateQuotationDto } from '../quotations/dto/quotation.dto';
import { QuotationsController } from '../quotations/quotations.controller';
import { QuotationsService } from '../quotations/quotations.service';
import { StorageService } from '../storage/storage.service';
import { CreateUserUseCase } from '../users/use-cases/create-user.usecase';

/* Each test here is a hole the audit found in the running application. Dependencies are plain fakes. */
/* eslint-disable @typescript-eslint/no-unsafe-argument */

const fake = (value: unknown) => value as any;
const asked = (user: object) => fake({ user, query: {} });

describe('notifications', () => {
  it('belong to the person in the token, never to everyone', async () => {
    const notification = {
      findMany: vi.fn().mockResolvedValue([]),
      count: vi.fn().mockResolvedValue(0),
      updateMany: vi.fn(),
      deleteMany: vi.fn(),
    };
    const controller = new NotificationsController(fake({ notification }));
    const request = asked({ sub: 'user-1', role: 'Customer' });

    await controller.getNotifications(request);
    await controller.markAllAsRead(request);
    await controller.deleteNotification(request, 'n-1');

    // Prisma ignores a filter whose value is undefined, which turned these into "everyone's".
    expect(notification.findMany.mock.calls[0][0].where).toEqual({
      userId: 'user-1',
    });
    expect(notification.updateMany.mock.calls[0][0].where.userId).toBe(
      'user-1',
    );
    expect(notification.deleteMany.mock.calls[0][0].where).toEqual({
      id: 'n-1',
      userId: 'user-1',
    });
  });
});

describe('executive metrics', () => {
  const contextOf = (user?: object) =>
    fake({
      switchToHttp: () => ({ getRequest: () => ({ user }) }),
    }) as ExecutionContext;

  it('are refused by a guard, because the cache answers before the handler runs', () => {
    for (const route of [
      'getDashboardMetrics',
      'getKpis',
      'getRevenueChartData',
      'getReportsMetricsData',
      'getProductionOverview',
    ] as const) {
      // Without the empty list, `toContain` passes on a route that has no guards at all.
      const guards: unknown[] =
        Reflect.getMetadata(
          GUARDS_METADATA,
          DashboardController.prototype[route],
        ) ?? [];
      expect(guards, route).toContain(StaffOnlyGuard);
    }
  });

  it('are for staff only', () => {
    const guard = new StaffOnlyGuard();
    expect(guard.canActivate(contextOf({ role: 'Manager' }))).toBe(true);
    for (const user of [
      { role: 'Customer' },
      { role: 'customer' },
      {},
      undefined,
    ]) {
      expect(() => guard.canActivate(contextOf(user))).toThrow(
        ForbiddenException,
      );
    }
  });
});

describe('payment proof', () => {
  it('never pulls an order back out of production', async () => {
    const prisma = {
      order: {
        findUnique: vi.fn().mockResolvedValue({
          id: 'o-1',
          status: 'In_Production',
          customer: { email: 'a@example.com' },
        }),
        updateMany: vi.fn().mockResolvedValue({ count: 0 }),
      },
      orderTimeline: { create: vi.fn() },
    };
    const controller = new CustomerOrdersController(
      fake(prisma),
      fake({}),
      fake({}),
    );
    await expect(
      controller.uploadPaymentProof(
        'o-1',
        asked({ sub: 'u-1', email: 'a@example.com' }),
      ),
    ).rejects.toThrow(BadRequestException);
    expect(
      prisma.order.updateMany.mock.calls[0][0].where.status.in,
    ).not.toContain('In_Production');
    expect(prisma.orderTimeline.create).not.toHaveBeenCalled();
  });
});

describe('proof decision', () => {
  const prismaWith = (user: object | null) =>
    fake({ user: { findUnique: vi.fn().mockResolvedValue(user) } });
  const customer = { id: 'c-1', email: 'buyer@example.com' };

  it('takes the customer, a member of the company, or the staff who represent them', async () => {
    const buyer = { email: 'buyer@example.com', customerId: null };
    const colleague = { email: 'other@example.com', customerId: 'c-1' };
    const as = (role: string) => ({ id: 'u', role });
    await assertMayDecideProof(prismaWith(buyer), customer, as('Customer'));
    await assertMayDecideProof(prismaWith(colleague), customer, as('Customer'));
    await assertMayDecideProof(prismaWith(null), customer, as('Sales'));
  });

  it.each([
    [
      'a stranger',
      'Customer',
      { email: 'x@example.com', customerId: 'c-2' },
      customer,
    ],
    ['an account that no longer exists', 'Customer', null, customer],
    [
      'a customer without email',
      'Customer',
      { email: 'x@example.com', customerId: null },
      { id: 'c-1', email: null },
    ],
    [
      'the operator who wants to start printing',
      'Production_Staff',
      null,
      customer,
    ],
    ['the designer who made it', 'Designer', null, customer],
  ])('refuses %s', async (_who, role, user, owner) => {
    await expect(
      assertMayDecideProof(prismaWith(user), owner, { id: 'u', role }),
    ).rejects.toThrow(ForbiddenException);
  });

  it('is checked on both routes before anything changes', async () => {
    const prisma = {
      user: { findUnique: vi.fn().mockResolvedValue(null) },
      proof: {
        findUnique: vi.fn().mockResolvedValue({
          id: 'pr-1',
          status: 'Pending_Approval',
          order: { id: 'o-1', status: 'Proof_Pending_Approval', customer },
        }),
      },
      $transaction: vi.fn(),
    };
    const operator = { id: 'u', role: 'Production_Staff' };
    await expect(
      new ApproveProofUseCase(fake(prisma), fake({}), fake({})).execute(
        'pr-1',
        { agreedToDisclaimer: true },
        operator,
      ),
    ).rejects.toThrow(ForbiddenException);
    await expect(
      new RejectProofUseCase(fake(prisma), fake({}), fake({})).execute(
        'pr-1',
        { customerNotes: 'Warna salah' },
        operator,
      ),
    ).rejects.toThrow(ForbiddenException);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
});

describe('private files on local disk', () => {
  let root: string;
  let storage: StorageService;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'mkp-files-'));
    vi.spyOn(process, 'cwd').mockReturnValue(root);
    vi.stubEnv('AZURE_STORAGE_CONNECTION_STRING', '');
    storage = new StorageService();
    fs.mkdirSync(path.join(root, 'public/invoices'), { recursive: true });
    fs.writeFileSync(path.join(root, 'public/invoices/INV-1.pdf'), '%PDF');
    fs.writeFileSync(path.join(root, 'secret.env'), 'x');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    vi.useRealTimers();
    fs.rmSync(root, { recursive: true });
  });

  const open = (url: string, change: Record<string, string> = {}) => {
    const query = {
      ...Object.fromEntries(new URL(url).searchParams),
      ...change,
    };
    return storage.resolveSignedPath(
      query.path,
      query.expires,
      query.signature,
    );
  };

  it('open with their own link only', async () => {
    const url = await storage.getSignedUrl('invoices/INV-1.pdf');
    expect(new URL(url).pathname).toBe('/api/v1/files');
    expect(open(url)).toBe(path.join(root, 'public/invoices/INV-1.pdf'));
    expect(open(url, { path: 'invoices/INV-2.pdf' })).toBeNull();
    expect(open(url, { expires: String(Date.now() + 9e9) })).toBeNull();
    expect(open(url, { signature: '' })).toBeNull();
  });

  it('close again after an hour', async () => {
    const url = await storage.getSignedUrl('invoices/INV-1.pdf');
    vi.useFakeTimers({ now: Date.now() + 61 * 60 * 1000 });
    expect(open(url)).toBeNull();
  });

  it('never reach outside the folder, not even with a valid signature', async () => {
    expect(open(await storage.getSignedUrl('../secret.env'))).toBeNull();
  });
});

describe('changing an order status by hand', () => {
  const controllerWith = (useCases: Record<string, unknown>) =>
    new OrdersController(
      fake({}),
      fake(useCases.update),
      fake({}),
      fake(useCases.approve),
      fake(useCases.cancel),
      fake({}),
      fake({}),
      fake(useCases.bulk),
      fake({}),
    );

  it('to approved goes through the approval limits, one by one or in bulk', async () => {
    const approve = {
      execute: vi
        .fn()
        .mockResolvedValueOnce({})
        .mockRejectedValueOnce(
          new ForbiddenException('Persetujuan Owner diperlukan'),
        ),
    };
    const update = { execute: vi.fn() };
    const bulk = { execute: vi.fn() };
    const controller = controllerWith({ approve, update, bulk });
    const sales = asked({ sub: 'u-1', role: 'Sales' });

    const result = await controller.bulkUpdateStatus(
      { ids: ['o-1', 'o-2'], status: 'Approved' },
      sales,
    );
    expect(result).toMatchObject({
      successCount: 1,
      failedCount: 1,
      updatedIds: ['o-1'],
    });
    expect(result.errors[0].reason).toBe('Persetujuan Owner diperlukan');
    expect(approve.execute).toHaveBeenCalledWith('o-2', 'u-1', 'Sales');
    expect(update.execute).not.toHaveBeenCalled();
    expect(bulk.execute).not.toHaveBeenCalled();
  });

  const order = {
    id: 'o-1',
    orderNumber: 'ORD-1',
    status: 'Proof_Pending_Approval',
  };
  const prismaWith = (openProofs: number, status: string) => ({
    order: {
      findUnique: vi.fn().mockResolvedValue({ ...order, status }),
      findMany: vi
        .fn()
        .mockResolvedValue([
          { ...order, status, _count: { proofs: openProofs } },
        ]),
    },
    proof: { count: vi.fn().mockResolvedValue(openProofs) },
    $transaction: vi.fn(),
  });

  it.each([
    [
      'speaks for the customer on a proof',
      'Proof_Pending_Approval',
      'Proof_Approved',
      1,
    ],
    [
      'starts printing before the proof is approved',
      'Approved',
      'In_Production',
      1,
    ],
  ])('never %s', async (_what, from, to, openProofs) => {
    const prisma = prismaWith(openProofs, from);
    const audit = { log: vi.fn() };
    await expect(
      new UpdateOrderStatusUseCase(fake(prisma), fake(audit), fake({})).execute(
        'o-1',
        { status: to },
        'u-1',
      ),
    ).rejects.toThrow(BadRequestException);
    const bulk = await new BulkUpdateOrderStatusUseCase(
      fake(prisma),
      fake(audit),
    ).execute({ ids: ['o-1'], status: to }, 'u-1');
    expect(bulk).toMatchObject({ successCount: 0, failedCount: 1 });
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
});

describe('quotations', () => {
  it('let only a manager or the owner decide on a discount', async () => {
    const service = { approveDiscount: vi.fn(), rejectDiscount: vi.fn() };
    const controller = new QuotationsController(fake(service), fake({}));
    for (const role of ['Sales', 'Customer']) {
      await expect(
        controller.approveDiscount('q-1', asked({ sub: 'u', role }), {}),
      ).rejects.toThrow(ForbiddenException);
      await expect(
        controller.rejectDiscount('q-1', asked({ sub: 'u', role }), {
          reason: 'x',
        }),
      ).rejects.toThrow(ForbiddenException);
    }
    await controller.approveDiscount(
      'q-1',
      asked({ sub: 'u', role: 'Manager' }),
      {},
    );
    expect(service.approveDiscount).toHaveBeenCalledTimes(1);
  });

  it('are saved the way the form sends them, with a plain date and terms', async () => {
    const create = vi.fn();
    const service = new QuotationsService(
      fake({ quotation: { create }, nextSequence: () => Promise.resolve(7) }),
    );
    await service.create({
      customerId: 'c-1',
      discountPercent: 0,
      validUntil: '2027-01-10',
      notes: 'Kirim bertahap',
      terms: 'DP 50%',
      items: [{ productId: 'p-1', quantity: 10, unitPrice: 800, subtotal: 1 }],
    });
    const { data } = create.mock.calls[0][0];
    expect(data.validUntil).toEqual(new Date('2027-01-10'));
    expect(data.notes).toContain('Kirim bertahap');
    expect(data.notes).toContain('DP 50%');
    // The line total comes from quantity and price, not from the request.
    expect(data.items.create[0].subtotal).toBe(8_000);
  });

  it('do not take a status or a total from the request', () => {
    const errors = validateSync(
      plainToInstance(UpdateQuotationDto, {
        status: 'Accepted',
        totalAmount: 1,
      }),
      { whitelist: true, forbidNonWhitelisted: true },
    );
    expect(errors.map((error) => error.property).sort()).toEqual([
      'status',
      'totalAmount',
    ]);
  });
});

it('a cart refuses quantities that would lower the total', () => {
  for (const quantity of [-5, 0, 1.5, 2_000_000, '3', undefined]) {
    expect(
      validateSync(plainToInstance(UpdateCartItemDto, { quantity })),
      String(quantity),
    ).not.toEqual([]);
    expect(
      validateSync(
        plainToInstance(GuestCartItemDto, {
          productId: '6f1c1f0e-3d5e-4c1b-9a53-0f6f3f1a7a11',
          quantity,
        }),
      ),
    ).not.toEqual([]);
  }
  expect(
    validateSync(plainToInstance(UpdateCartItemDto, { quantity: 3 })),
  ).toEqual([]);
});

describe('payment webhook', () => {
  const configured = { get: () => 'rahasia' };

  it('without a signature or with a wrong one is refused, not answered with 200', async () => {
    const useCase = new PaymentWebhookUseCase(
      fake({}),
      fake(configured),
      fake({}),
    );
    const controller = new WebhooksController(useCase);
    const request = fake({
      body: { transactionId: 't-1' },
      rawBody: Buffer.from('{}'),
    });
    await expect(controller.handlePaymentWebhook(request)).rejects.toThrow(
      UnauthorizedException,
    );
    await expect(
      controller.handlePaymentWebhook(request, 'salah'),
    ).rejects.toThrow(UnauthorizedException);
  });

  it('is accepted for the exact bytes that were signed, and names no user', async () => {
    const payload = {
      invoiceId: 'i-1',
      amount: 1_000,
      paymentMethod: 'E_Wallet',
      transactionId: 't-1',
      status: 'SUCCESS',
      timestamp: 'now',
    };
    // Providers may format their JSON differently from JSON.stringify.
    const raw = JSON.stringify(payload, null, 2);
    const signature = createHmac('sha256', 'rahasia').update(raw).digest('hex');
    const record = { execute: vi.fn().mockResolvedValue({ id: 'i-1' }) };
    const prisma = {
      payment: { findFirst: vi.fn().mockResolvedValue(null) },
    };
    const controller = new WebhooksController(
      new PaymentWebhookUseCase(fake(prisma), fake(configured), fake(record)),
    );
    await expect(
      controller.handlePaymentWebhook(
        fake({ body: payload, rawBody: Buffer.from(raw) }),
        signature,
      ),
    ).resolves.toMatchObject({ status: 'SUCCESS' });
    // A made-up user id used to break the audit log after the money was recorded.
    expect(record.execute.mock.calls[0].at(-1)).toBeUndefined();
  });
});

describe('invoices', () => {
  it('are found through the customer record, never through the id of the user', async () => {
    const findFirst = vi.fn().mockResolvedValue({ id: 'i-1', payments: [] });
    const balance = {
      execute: vi.fn().mockResolvedValue({ outstandingBalance: 0 }),
    };
    const controller = new FinanceController(
      fake({ invoice: { findFirst } }),
      fake({}),
      fake({}),
      fake(balance),
      fake({}),
      fake({}),
      fake({}),
    );
    const own = {
      OR: [{ members: { some: { id: 'user-1' } } }, { email: 'a@example.com' }],
    };

    await controller.getInvoice(
      'i-1',
      asked({ sub: 'user-1', email: 'a@example.com', role: 'Customer' }),
    );
    expect(findFirst.mock.calls[0][0].where).toEqual({
      id: 'i-1',
      customer: own,
    });

    // An account without email must not match every customer without email.
    await controller.getInvoicePdf(
      'i-1',
      asked({ sub: 'user-1', role: 'Customer' }),
    );
    expect(findFirst.mock.calls[1][0].where.customer).toEqual({
      OR: [own.OR[0]],
    });
  });
});

describe('a new staff account', () => {
  it('can sign in straight away, however the email was typed', async () => {
    const user = {
      findUnique: vi.fn().mockResolvedValue(null),
      create: vi.fn(({ data }: { data: object }) =>
        Promise.resolve({ id: 'u-9', ...data }),
      ),
    };
    await new CreateUserUseCase(fake({ user }), fake({ log: vi.fn() })).execute(
      {
        email: ' Budi@Example.com ',
        password: 'rahasia-sekali',
        fullName: 'Budi',
        roleId: 'r-1',
      },
      'owner',
      'Owner',
    );
    expect(user.create.mock.calls[0][0].data).toMatchObject({
      email: 'budi@example.com',
      status: 'ACTIVE',
      emailVerified: true,
    });
  });
});

it('credit terms are not for sales to set', async () => {
  const controller = new CustomersController(
    fake({}),
    fake({}),
    fake({}),
    fake({}),
    fake({}),
  );
  await expect(
    controller.updateCreditTerms(
      'c-1',
      { creditLimit: 1e9, paymentTermDays: 90 },
      asked({ sub: 'u', role: 'Sales' }),
    ),
  ).rejects.toThrow(ForbiddenException);
});

describe('placing an order', () => {
  const setup = (customer: object, existing: object | null = null) => {
    const created = vi.fn(({ data }: { data: object }) =>
      Promise.resolve({ id: 'o-1', ...data }),
    );
    const tx = {
      order: { create: created },
      orderLedger: { create: vi.fn() },
      cartItem: { deleteMany: vi.fn() },
    };
    const prisma = {
      user: {
        findUnique: vi.fn().mockResolvedValue({ email: 'a@example.com' }),
      },
      customer: {
        findFirst: vi.fn().mockResolvedValue(customer),
        findUnique: vi.fn().mockResolvedValue(customer),
      },
      order: { findFirst: vi.fn().mockResolvedValue(existing) },
      product: {
        findMany: vi.fn().mockResolvedValue([
          {
            id: 'p-1',
            name: 'Brosur',
            status: 'Active',
            basePrice: 1_000,
            pricingTiers: [],
          },
        ]),
      },
      $transaction: vi.fn((work: (client: object) => unknown) => work(tx)),
    };
    return {
      created,
      prisma,
      useCase: new CreateOrderUseCase(fake(prisma), fake({ log: vi.fn() })),
    };
  };
  const items = [{ productId: 'p-1', quantity: 100 }];

  it('charges the delivery the customer saw, and keeps the address', async () => {
    const { created, useCase } = setup({ id: 'c-1', creditStatus: 'ACTIVE' });
    await useCase.execute(
      {
        items,
        deliveryMethod: 'express',
        shippingAddress: 'Jl. Melati 5, Bandung',
        notes: 'Hubungi dulu',
      },
      'u-1',
    );
    const { data } = created.mock.calls[0][0] as {
      data: Record<string, unknown>;
    };
    expect(data).toMatchObject({
      subtotal: 100_000,
      tax: 11_000,
      shipping: 75_000,
      totalAmount: 186_000,
    });
    expect(data.notes).toContain('Jl. Melati 5, Bandung');
    expect(data.notes).toContain('Hubungi dulu');
  });

  it('needs an address unless it is picked up', () => {
    const problems = (dto: object) =>
      validateSync(plainToInstance(CreateOrderDto, { items, ...dto })).map(
        (error) => error.property,
      );
    expect(problems({ deliveryMethod: 'standard' })).toEqual([
      'shippingAddress',
    ]);
    expect(problems({ deliveryMethod: 'pickup' })).toEqual([]);
    expect(problems({ deliveryMethod: 'gratis' })).toEqual(['deliveryMethod']);
  });

  it('is refused for a suspended customer who orders for themselves', async () => {
    const { created, useCase } = setup({
      id: 'c-1',
      creditStatus: 'SUSPENDED',
    });
    await expect(useCase.execute({ items }, 'u-1')).rejects.toThrow(
      BadRequestException,
    );
    expect(created).not.toHaveBeenCalled();
  });

  it('never returns the order of someone who used the same idempotency key', async () => {
    const { prisma, useCase } = setup({ id: 'c-1', creditStatus: 'ACTIVE' });
    await useCase.execute({ items, idempotencyKey: 'sama' }, 'u-1');
    expect(prisma.order.findFirst.mock.calls[0][0].where).toEqual({
      idempotencyKey: 'sama',
      customerId: 'c-1',
    });
  });
});
