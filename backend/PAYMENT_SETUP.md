# Razorpay payment setup

Online OPD payments use Razorpay Orders and Checkout. The backend verifies the Checkout signature and confirms the captured payment with Razorpay before marking an appointment paid. Patient cancellation requests a full refund through Razorpay; pending and failed refunds remain visible in the patient booking list.

## Configure credentials

Add these values to `backend/.env`; never place the secret values in frontend code or commit them:

```env
RAZORPAY_KEY_ID=rzp_test_your_key_id
RAZORPAY_KEY_SECRET=your_key_secret
RAZORPAY_WEBHOOK_SECRET=your_webhook_secret
```

Start with Razorpay test-mode credentials. The public key ID is returned only when creating a Checkout order. The key secret is used only by the backend.

## Configure webhooks

Add a Razorpay webhook pointing to `https://your-domain/api/webhooks/razorpay` and use the exact same secret as `RAZORPAY_WEBHOOK_SECRET`. Subscribe to:

- `payment.captured`
- `refund.processed`
- `refund.failed`

The webhook endpoint verifies Razorpay's signature against the unmodified request body. It returns an error for invalid signatures so they are not accepted as payment updates.

Patients must sign in before booking to pay online from **My Visits**. Guest bookings remain unpaid and are payable at the hospital desk. A cancellation is not reported as refunded until Razorpay confirms it; pending and failed refunds are shown separately, and failed refunds can be retried from the patient booking list.

Without valid credentials, online payment and paid-appointment refunds fail explicitly. Do not use a production deployment until live credentials, webhook delivery, refund behavior, and the site's HTTPS configuration have been tested.
