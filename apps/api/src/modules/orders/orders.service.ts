import { ALLERGEN_SAFETY_DISCLAIMER, type OrderDto } from '@twiggy/shared';
import type { AppRepository, OrderRecord } from '../../db/repository.js';
import { AppError } from '../../lib/errors.js';

export function toOrderDto(order: OrderRecord): OrderDto {
  return {
    id: order.id,
    restaurantId: order.restaurantId,
    ...(order.restaurantName !== undefined ? { restaurantName: order.restaurantName } : {}),
    cartId: order.cartId,
    status: order.status,
    deliveryAddress: order.deliveryAddress,
    deliveryLat: order.deliveryLat,
    deliveryLng: order.deliveryLng,
    subtotalInr: order.subtotalInr,
    deliveryFeeInr: order.deliveryFeeInr,
    taxInr: order.taxInr,
    totalInr: order.totalInr,
    prepMinutesMax: order.prepMinutesMax,
    estimatedTravelMinutes: order.estimatedTravelMinutes,
    estimatedEtaMinutes: order.estimatedEtaMinutes,
    idempotencyKey: order.idempotencyKey,
    confirmedAt: order.confirmedAt.toISOString(),
    statusUpdatedAt: order.statusUpdatedAt.toISOString(),
    createdAt: order.createdAt.toISOString(),
    items: order.items.map((item) => ({
      id: item.id,
      dishId: item.dishId,
      dishNameSnapshot: item.dishNameSnapshot,
      vegTypeSnapshot: item.vegTypeSnapshot,
      jainFriendlySnapshot: item.jainFriendlySnapshot,
      allergensSnapshot: item.allergensSnapshot,
      ingredientsAvailableSnapshot: item.ingredientsAvailableSnapshot,
      allergenMetadataStatusSnapshot: item.allergenMetadataStatusSnapshot,
      unitPriceInr: item.unitPriceInr,
      quantity: item.quantity,
      lineTotalInr: item.lineTotalInr,
    })),
    allergenDisclaimer: ALLERGEN_SAFETY_DISCLAIMER,
  };
}

export class OrdersService {
  constructor(private readonly repo: AppRepository) {}

  async getOrderForUser(userId: string, orderId: string): Promise<OrderDto> {
    const order = await this.repo.findOrderByIdForUser(orderId, userId);
    if (!order) {
      throw new AppError(404, 'NOT_FOUND', `Order ${orderId} not found.`);
    }
    return toOrderDto(order);
  }

  async listOrdersForUser(
    userId: string,
    limit = 20,
    offset = 0,
  ): Promise<{ orders: OrderDto[]; total: number; limit: number; offset: number }> {
    const { items, total } = await this.repo.listOrdersForUser(userId, limit, offset);
    return {
      orders: items.map(toOrderDto),
      total,
      limit,
      offset,
    };
  }
}
