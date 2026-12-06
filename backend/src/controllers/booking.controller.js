import { createBookingForPassenger } from '../services/booking.service.js';

export async function createBooking(req, res) {
  const { booking, paymentUrl } = await createBookingForPassenger(
    req.user.id,
    req.body,
  );

  return res.status(201).json({ booking, payment_url: paymentUrl });
}
