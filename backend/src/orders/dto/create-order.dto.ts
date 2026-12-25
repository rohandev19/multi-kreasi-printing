import { Type } from 'class-transformer';
import {
  IsArray,
  IsDateString,
  IsIn,
  IsNotEmpty,
  IsOptional,
  IsInt,
  IsString,
  MaxLength,
  Min,
  MinLength,
  ValidateIf,
  ValidateNested,
} from 'class-validator';

export class OrderItemDto {
  @IsString()
  @IsNotEmpty()
  productId!: string;

  @IsInt()
  @Min(1)
  quantity!: number;

  @IsOptional()
  @IsString()
  notes?: string;
}

export const DELIVERY_FEES = { pickup: 0, standard: 25_000, express: 75_000 };

export class CreateOrderDto {
  @IsOptional()
  @IsIn(Object.keys(DELIVERY_FEES))
  deliveryMethod?: keyof typeof DELIVERY_FEES;

  /** Required once the order has to travel. */
  @ValidateIf(
    (dto: CreateOrderDto) =>
      dto.deliveryMethod === 'standard' || dto.deliveryMethod === 'express',
  )
  @IsString()
  @MinLength(10, { message: 'Alamat pengiriman wajib diisi lengkap' })
  @MaxLength(500)
  shippingAddress?: string;

  @IsOptional()
  @IsString()
  idempotencyKey?: string;

  @IsOptional()
  @IsString()
  customerId?: string;

  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => OrderItemDto)
  items!: OrderItemDto[];

  @IsOptional()
  @IsString()
  @IsIn(['Low', 'Normal', 'High', 'Urgent'])
  priority?: string;

  @IsOptional()
  @IsDateString()
  estimatedDeliveryDate?: string;

  @IsOptional()
  @IsString()
  notes?: string;
}
