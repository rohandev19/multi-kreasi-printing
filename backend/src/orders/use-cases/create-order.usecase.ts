import {
  Injectable,
  BadRequestException,
  ConflictException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { CreateOrderDto, DELIVERY_FEES } from '../dto/create-order.dto';
import { OrderLogic } from '../domain/order.entity';
import { AuditService } from '../../audit/audit.service';
import { PricingTierLogic } from '../../products/domain/pricing-tier';

@Injectable()
export class CreateOrderUseCase {
  constructor(
    private prisma: PrismaService,
    private audit: AuditService,
  ) {}

  /** Only an order of the same customer: the key is chosen by the client, so it proves nothing. */
  private findByKey(idempotencyKey: string, customerId: string) {
    return this.prisma.order.findFirst({
      where: { idempotencyKey, customerId },
      include: { items: true, timeline: true },
    });
  }

  async execute(dto: CreateOrderDto, currentUserId: string) {
    if (dto.items.length === 0)
      throw new BadRequestException('Order must have at least one item');

    let finalCustomerId = dto.customerId;

    if (!finalCustomerId) {
      // Find current user
      const currentUser = await this.prisma.user.findUnique({
        where: { id: currentUserId },
      });
      if (!currentUser) throw new BadRequestException('User tidak ditemukan');

      // Check if they have a Customer profile or create one atomically (prevents P2002 race on concurrent checkouts)
      let customer = await this.prisma.customer.findFirst({
        where: { email: currentUser.email },
      });

      if (!customer) {
        customer = await this.prisma.customer.upsert({
          where: { email: currentUser.email },
          update: {},
          create: {
            companyName: currentUser.fullName || 'Customer Individual',
            email: currentUser.email,
            loyaltyTier: 'Bronze',
          },
        });
      }
      finalCustomerId = customer.id;
    }

    const customer = await this.prisma.customer.findUnique({
      where: { id: finalCustomerId },
    });
    if (!customer) throw new BadRequestException('Customer tidak ditemukan');

    if (dto.idempotencyKey) {
      const existingOrder = await this.findByKey(
        dto.idempotencyKey,
        finalCustomerId,
      );
      if (existingOrder) return existingOrder;
    }

    if (customer.creditStatus === 'SUSPENDED') {
      throw new BadRequestException(
        'Akun kredit pelanggan ditangguhkan (SUSPENDED). Pemesanan baru tidak diizinkan.',
      );
    }
    if (customer.creditStatus === 'ON_HOLD') {
      throw new BadRequestException(
        'Akun kredit pelanggan dalam status ON_HOLD. Silakan selesaikan kewajiban pembayaran tertunggak.',
      );
    }

    // Fetch product details for validation and pricing (deduplicated & sorted deterministically to prevent deadlocks)
    const uniqueProductIds = [
      ...new Set(dto.items.map((i) => i.productId)),
    ].sort();
    const products = await this.prisma.product.findMany({
      where: { id: { in: uniqueProductIds } },
      include: { pricingTiers: true },
    });

    if (products.length !== uniqueProductIds.length) {
      throw new BadRequestException('Satu atau lebih produk tidak ditemukan');
    }

    const orderItemsData = dto.items.map((itemDto) => {
      const product = products.find((p) => p.id === itemDto.productId)!;
      if (product.status !== 'Active') {
        throw new BadRequestException(`Produk ${product.name} tidak aktif`);
      }

      const unitPrice =
        product.pricingTiers.length > 0
          ? PricingTierLogic.calculateUnitPrice(
              product.pricingTiers.map((t) => ({
                minQuantity: t.minQuantity,
                maxQuantity: t.maxQuantity,
                unitPrice: Number(t.unitPrice),
              })),
              itemDto.quantity,
            )
          : Number(product.basePrice);

      const subtotal = unitPrice * itemDto.quantity;
      return {
        productId: product.id,
        quantity: itemDto.quantity,
        unitPrice,
        subtotal,
        notes: itemDto.notes,
      };
    });

    const { subtotal, tax, total } = OrderLogic.calculateTotal(orderItemsData);
    const shipping = dto.deliveryMethod ? DELIVERY_FEES[dto.deliveryMethod] : 0;
    // The order has no column for either, and production and warehouse both read the notes.
    const notes = [
      dto.deliveryMethod && `Pengiriman: ${dto.deliveryMethod}`,
      dto.shippingAddress && `Alamat kirim: ${dto.shippingAddress}`,
      dto.notes,
    ]
      .filter(Boolean)
      .join('\n');
    const orderNumber = OrderLogic.generateOrderNumber();

    try {
      const order = await this.prisma.$transaction(
        async (tx) => {
          const created = await tx.order.create({
            data: {
              orderNumber,
              customerId: finalCustomerId,
              idempotencyKey: dto.idempotencyKey || null,
              priority: dto.priority || 'Normal',
              subtotal,
              tax,
              shipping,
              totalAmount: total + shipping,
              estimatedDeliveryDate: dto.estimatedDeliveryDate
                ? new Date(dto.estimatedDeliveryDate)
                : null,
              notes: notes || null,
              status: 'Draft',
              items: {
                create: orderItemsData,
              },
              timeline: {
                create: {
                  status: 'Draft',
                  createdBy: currentUserId,
                  notes: 'Pesanan dibuat (Draft)',
                },
              },
            },
            include: { items: true, timeline: true },
          });

          const signature = OrderLogic.generateLedgerSignature(
            created.id,
            created.status,
            Number(created.totalAmount),
          );

          await tx.orderLedger.create({
            data: {
              orderId: created.id,
              status: created.status,
              amount: created.totalAmount,
              signature,
            },
          });

          // Clear user's cart after successful order creation
          await tx.cartItem.deleteMany({
            where: {
              cart: {
                userId: currentUserId,
              },
            },
          });

          return created;
        },
        {
          timeout: 5000, // Pilar 3: Resilience (Explicit Timeout)
        },
      );

      await this.audit.log({
        userId: currentUserId,
        action: 'ORDER_CREATED',
        entityType: 'Order',
        entityId: order.id,
        newValue: { orderNumber: order.orderNumber, total: order.totalAmount },
      });

      return order;
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        if (dto.idempotencyKey) {
          const existingOrder = await this.findByKey(
            dto.idempotencyKey,
            finalCustomerId,
          );
          if (existingOrder) return existingOrder;
        }
        throw new ConflictException(
          'Pesanan ganda terdeteksi (Race Condition)',
        );
      }
      throw error;
    }
  }
}
