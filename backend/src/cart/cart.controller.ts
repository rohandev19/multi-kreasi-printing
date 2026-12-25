import {
  Controller,
  Post,
  Body,
  Req,
  Get,
  Patch,
  Delete,
  Param,
} from '@nestjs/common';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { UseGuards } from '@nestjs/common';
import { CartMergeService } from './cart-merge.service';
import { GuestCartItemDto } from './dto/guest-cart-item.dto';
import { MergeCartDto } from './dto/merge-cart.dto';
import { UpdateCartItemDto } from './dto/update-cart-item.dto';
import type { AuthenticatedRequest } from '../auth/jwt.service';

@Controller('api/v1/cart')
@UseGuards(JwtAuthGuard)
export class CartController {
  constructor(private readonly cartMergeService: CartMergeService) {}

  @Post('merge')
  async mergeCart(@Body() dto: MergeCartDto, @Req() req: AuthenticatedRequest) {
    const userId = req.user!.sub;
    return this.cartMergeService.mergeGuestCart(userId, dto.guestCartItems);
  }

  @Get()
  async getCart(@Req() req: AuthenticatedRequest) {
    const userId = req.user!.sub;
    // Calling merge without new items will just fetch and calculate current cart
    return this.cartMergeService.mergeGuestCart(userId, []);
  }

  @Post('items')
  async addItem(
    @Body() body: GuestCartItemDto,
    @Req() req: AuthenticatedRequest,
  ) {
    const userId = req.user!.sub;
    return this.cartMergeService.mergeGuestCart(userId, [body]);
  }

  @Patch('items/:productId')
  async updateItem(
    @Param('productId') productId: string,
    @Body() body: UpdateCartItemDto,
    @Req() req: AuthenticatedRequest,
  ) {
    const userId = req.user!.sub;
    return this.cartMergeService.updateItemQuantity(
      userId,
      productId,
      body.quantity,
    );
  }

  @Delete('items/:productId')
  async removeItem(
    @Param('productId') productId: string,
    @Req() req: AuthenticatedRequest,
  ) {
    const userId = req.user!.sub;
    return this.cartMergeService.removeItem(userId, productId);
  }

  @Delete()
  async clearCart(@Req() req: AuthenticatedRequest) {
    const userId = req.user!.sub;
    return this.cartMergeService.clearCart(userId);
  }
}
