import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '../../../utils/test-utils';
import api from '../../../api/axios';
import { CheckoutPage } from '../CheckoutPage';

vi.mock('../../../api/axios', () => ({ default: { post: vi.fn() } }));
vi.mock('../../../hooks/useCart', () => ({
  useCart: () => ({
    items: [
      { productId: 'p-1', productName: 'X-Banner', quantity: 2, unitPrice: 100_000, subtotal: 200_000 },
    ],
    fetchCart: vi.fn(),
  }),
}));

const address = () => screen.queryByPlaceholderText(/Masukkan alamat pengiriman lengkap/);
const submit = () => fireEvent.click(screen.getByRole('button', { name: /Buat Pesanan Sekarang/ }));
const sent = () => vi.mocked(api.post).mock.calls[0]?.[1];

describe('CheckoutPage', () => {
  beforeEach(() => {
    vi.mocked(api.post).mockReset().mockResolvedValue({ data: { id: 'o-1' } });
  });

  it('shows what is in the cart, and nothing that is not', () => {
    render(<CheckoutPage />);
    expect(screen.getByText('2x X-Banner')).toBeInTheDocument();
    expect(screen.queryByText(/Kartu Nama|Brosur/)).not.toBeInTheDocument();
  });

  it('sends the address and the delivery the customer chose', async () => {
    render(<CheckoutPage />);
    fireEvent.click(screen.getByDisplayValue('express'));
    fireEvent.change(address()!, { target: { value: '  Jl. Melati 5, Bandung 40111 ' } });
    submit();
    await waitFor(() => expect(api.post).toHaveBeenCalledTimes(1));
    expect(sent()).toMatchObject({
      items: [{ productId: 'p-1', quantity: 2 }],
      deliveryMethod: 'express',
      shippingAddress: 'Jl. Melati 5, Bandung 40111',
    });
  });

  it('does not place an order that has nowhere to go', () => {
    render(<CheckoutPage />);
    submit();
    expect(api.post).not.toHaveBeenCalled();
  });

  it('asks for no address when the order is picked up', async () => {
    render(<CheckoutPage />);
    fireEvent.click(screen.getByDisplayValue('pickup'));
    expect(address()).toBeNull();
    submit();
    await waitFor(() => expect(api.post).toHaveBeenCalledTimes(1));
    expect(sent()).toMatchObject({ deliveryMethod: 'pickup', shippingAddress: undefined });
  });
});
