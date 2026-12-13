import {
  createBookingForPassenger,
  getBookingForPassenger,
  getMyBookingForTrip,
} from '../services/booking.service.js';

export async function createBooking(req, res) {
  const { booking, paymentUrl } = await createBookingForPassenger(
    req.user.id,
    req.body,
  );

  return res.status(201).json({ booking, payment_url: paymentUrl });
}

export async function getBooking(req, res) {
  const booking = await getBookingForPassenger(req.user.id, req.params.id);

  return res.status(200).json({ booking });
}

export async function getMyBooking(req, res) {
  const booking = await getMyBookingForTrip(req.user.id, req.params.id);

  return res.status(200).json({ booking });
}
