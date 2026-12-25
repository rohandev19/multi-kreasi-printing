import { ForbiddenException } from '@nestjs/common';
import type { PrismaService } from '../../prisma/prisma.service';

const STAFF_WHO_MAY_DECIDE = ['Owner', 'Manager', 'Sales'];

/** Approving a proof starts printing at the customer's expense, so it takes the customer or the staff who represent them. */
export async function assertMayDecideProof(
  prisma: PrismaService,
  customer: { id?: string; email: string | null },
  currentUser: { id: string; role: string },
): Promise<void> {
  if (STAFF_WHO_MAY_DECIDE.includes(currentUser.role)) return;

  if (currentUser.role === 'Customer') {
    const user = await prisma.user.findUnique({
      where: { id: currentUser.id },
      select: { email: true, customerId: true },
    });
    const sameEmail = !!user?.email && user.email === customer.email;
    const sameCompany = !!user?.customerId && user.customerId === customer.id;
    if (sameEmail || sameCompany) return;
  }

  throw new ForbiddenException(
    'Anda tidak memiliki izin untuk memutuskan bukti cetak pesanan ini',
  );
}
