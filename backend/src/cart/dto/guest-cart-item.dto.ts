import { IsUUID, IsInt, Max, Min } from 'class-validator';

export class GuestCartItemDto {
  @IsUUID()
  productId: string;

  @IsInt()
  @Min(1)
  @Max(1_000_000)
  quantity: number;
}
