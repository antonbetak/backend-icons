import express from 'express'
import cors from 'cors'
import dotenv from 'dotenv'
import Stripe from 'stripe'
import admin from 'firebase-admin'
import nodemailer from 'nodemailer'

dotenv.config()

const app = express()

// ----------------------
// ENV
// ----------------------
const PORT = process.env.PORT || 4242
const CLIENT_URL = process.env.CLIENT_URL || 'http://localhost:5173'

if (!process.env.STRIPE_SECRET_KEY) {
  console.error('❌ Missing STRIPE_SECRET_KEY in .env')
  process.exit(1)
}

if (!admin.apps.length) {
  admin.initializeApp({
    credential: admin.credential.applicationDefault(),
  })
}

const firestore = admin.firestore()
const stripe = new Stripe(process.env.STRIPE_SECRET_KEY)

// ----------------------
// Middleware
// ----------------------
app.use(
  cors({
    origin: CLIENT_URL,
    methods: ['GET', 'POST', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'x-admin-key', 'stripe-signature'],
  })
)

// ----------------------
// Utils
// ----------------------
const toCents = (price) => {
  if (price === null || price === undefined) return 0

  const cleaned = String(price)
    .replace('$', '')
    .replace('MXN', '')
    .trim()

  const num = Number(cleaned)
  if (Number.isNaN(num)) return 0

  return Math.round(num * 100)
}

const isValidImageUrl = (value) => {
  if (!value || typeof value !== 'string') return false
  if (value.length > 2048) return false
  try {
    const parsed = new URL(value)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch (error) {
    return false
  }
}

const formatCurrency = (value, currency = 'MXN') => {
  const amount = Number(value ?? 0) || 0
  try {
    return new Intl.NumberFormat('es-MX', {
      style: 'currency',
      currency: currency.toUpperCase(),
    }).format(amount)
  } catch (error) {
    return `$${amount.toFixed(2)} ${currency.toUpperCase()}`
  }
}

const statusLabels = {
  confirmed: 'Confirmado',
  shipped: 'Enviado',
  delivered: 'Entregado',
  cancelled: 'Cancelado',
}

const buildItemsList = (items) =>
  (Array.isArray(items) ? items : [])
    .map((item) => `${item.name ?? 'Producto'} × ${item.qty ?? 1}`)
    .join('\n')

const buildItemsHtml = (items) =>
  (Array.isArray(items) ? items : [])
    .map(
      (item) =>
        `<li>${item.name ?? 'Producto'} × ${item.qty ?? 1} (${item.size ?? 'Talla única'})</li>`
    )
    .join('')

const getTransporter = () => {
  if (!process.env.SMTP_USER || !process.env.SMTP_PASS) {
    return null
  }

  if (process.env.SMTP_HOST) {
    return nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port: Number(process.env.SMTP_PORT ?? 587),
      secure: process.env.SMTP_SECURE === 'true',
      auth: {
        user: process.env.SMTP_USER,
        pass: process.env.SMTP_PASS,
      },
    })
  }

  return nodemailer.createTransport({
    service: 'gmail',
    auth: {
      user: process.env.SMTP_USER,
      pass: process.env.SMTP_PASS,
    },
  })
}

const sendEmail = async ({ to, subject, text, html }) => {
  const transporter = getTransporter()
  if (!transporter) {
    console.warn('⚠️ SMTP credentials missing, skipping email')
    return
  }

  await transporter.sendMail({
    from: process.env.SMTP_FROM || process.env.SMTP_USER,
    to,
    subject,
    text,
    html,
  })
}

const notifyAdmins = async (order) => {
  const adminsSnap = await firestore.collection('users').where('role', '==', 'admin').get()
  const emails = adminsSnap.docs
    .map((docSnap) => docSnap.data()?.email)
    .filter(Boolean)

  if (!emails.length) return

  const subject = `🛍️ Nuevo pedido confirmado - ICONS (#${order.id})`
  const totals = order.totals ?? {}
  const address = order.shipping?.addressSnapshot ?? {}

  const text = `Nuevo pedido confirmado\n\nID: ${order.id}\nCliente: ${order.customerEmail}\nTotal: ${formatCurrency(
    totals.total,
    totals.currency
  )}\n\nItems:\n${buildItemsList(order.items)}\n\nDirección:\n${address.fullName ?? ''}\n${
    address.street ?? ''
  } ${address.extNumber ?? ''} ${address.intNumber ?? ''}\n${address.neighborhood ?? ''}\n${
    address.city ?? ''
  }, ${address.state ?? ''} ${address.zip ?? ''}\n${address.phone ?? ''}`

  const html = `<h2>Nuevo pedido confirmado</h2>
    <p><strong>ID:</strong> ${order.id}</p>
    <p><strong>Cliente:</strong> ${order.customerEmail}</p>
    <p><strong>Total:</strong> ${formatCurrency(totals.total, totals.currency)}</p>
    <h3>Items</h3>
    <ul>${buildItemsHtml(order.items)}</ul>
    <h3>Dirección</h3>
    <p>${address.fullName ?? ''}</p>
    <p>${address.street ?? ''} ${address.extNumber ?? ''} ${address.intNumber ?? ''}</p>
    <p>${address.neighborhood ?? ''}</p>
    <p>${address.city ?? ''}, ${address.state ?? ''} ${address.zip ?? ''}</p>
    <p>${address.phone ?? ''}</p>`

  await sendEmail({ to: emails, subject, text, html })
}

const notifyCustomerStatus = async (order, newStatus) => {
  if (!order.customerEmail) return

  const statusLabel = statusLabels[newStatus] ?? newStatus
  const totals = order.totals ?? {}

  const subject = `Actualización de tu pedido - ICONS (#${order.id})`
  const text = `Hola, tu pedido ${order.id} ahora está: ${statusLabel}.\n\nProductos:\n${buildItemsList(
    order.items
  )}\n\nTotal: ${formatCurrency(totals.total, totals.currency)}\n\nGracias por comprar en ICONS.`

  const html = `<h2>Actualización de tu pedido</h2>
    <p>Tu pedido <strong>#${order.id}</strong> ahora está: <strong>${statusLabel}</strong>.</p>
    <h3>Productos</h3>
    <ul>${buildItemsHtml(order.items)}</ul>
    <p><strong>Total:</strong> ${formatCurrency(totals.total, totals.currency)}</p>
    <p>Gracias por comprar en ICONS.</p>`

  await sendEmail({ to: order.customerEmail, subject, text, html })
}

// ----------------------
// Routes
// ----------------------
app.get('/', (_req, res) => {
  res.json({
    ok: true,
    message: 'Stripe backend running',
    clientUrl: CLIENT_URL,
  })
})

app.post('/webhook', express.raw({ type: 'application/json' }), async (req, res) => {
  const signature = req.headers['stripe-signature']

  if (!signature || !process.env.STRIPE_WEBHOOK_SECRET) {
    return res.status(400).send('Missing Stripe signature or webhook secret')
  }

  let event

  try {
    event = stripe.webhooks.constructEvent(req.body, signature, process.env.STRIPE_WEBHOOK_SECRET)
  } catch (err) {
    console.error('❌ Webhook signature verification failed:', err?.message)
    return res.status(400).send(`Webhook Error: ${err?.message}`)
  }

  if (event.type === 'checkout.session.completed') {
    const session = event.data.object
    const sessionId = session.id

    try {
      const ordersSnap = await firestore
        .collection('orders')
        .where('payment.checkoutSessionId', '==', sessionId)
        .limit(1)
        .get()

      if (ordersSnap.empty) {
        console.warn('⚠️ Order not found for session:', sessionId)
        return res.json({ received: true })
      }

      const docSnap = ordersSnap.docs[0]
      const orderRef = docSnap.ref
      const orderData = { id: docSnap.id, ...docSnap.data() }

      await orderRef.update({
        'payment.status': 'paid',
        'payment.paymentIntentId': session.payment_intent ?? null,
        'payment.paidAt': admin.firestore.FieldValue.serverTimestamp(),
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      })

      if (orderData?.order?.status === 'confirmed') {
        await notifyAdmins(orderData)
      }
    } catch (err) {
      console.error('❌ Error handling checkout.session.completed:', err)
      return res.status(500).send('Webhook handler failed')
    }
  }

  return res.json({ received: true })
})

app.use(express.json())

// ✅ CREATE CHECKOUT SESSION
app.post('/create-checkout-session', async (req, res) => {
  try {
    const { cartItems, uid, email, addressId } = req.body || {}

    if (!cartItems || !Array.isArray(cartItems) || cartItems.length === 0) {
      return res
        .status(400)
        .json({ error: 'cartItems is required and must not be empty' })
    }

    const line_items = cartItems.map((item) => {
      const name = item?.name || 'Producto ICONS'
      const qty = Number(item?.qty ?? 1) || 1
      const size = item?.size ? ` · ${item.size}` : ''
      const unit_amount = toCents(item?.price)

      if (!unit_amount || unit_amount <= 0) {
        throw new Error(`Invalid price for item: ${name}`)
      }

      const imageUrl = isValidImageUrl(item?.imageUrl) ? item.imageUrl : null

      return {
        quantity: qty,
        price_data: {
          currency: 'mxn',
          unit_amount,
          product_data: {
            name: `${name}${size}`,
            images: imageUrl ? [imageUrl] : undefined,
            metadata: {
              productId: item?.productId || '',
              size: item?.size || '',
            },
          },
        },
      }
    })

    const session = await stripe.checkout.sessions.create({
      mode: 'payment',
      payment_method_types: ['card'],
      line_items,
      success_url: `${CLIENT_URL}/#/success?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${CLIENT_URL}/#/pago`,
      customer_email: email || undefined,
      metadata: {
        uid: uid || '',
        email: email || '',
        addressId: addressId || '',
      },
    })

    return res.json({ url: session.url, sessionId: session.id })
  } catch (err) {
    console.error('❌ create-checkout-session error:', err)
    return res.status(500).json({
      error: err?.message || 'Internal server error',
    })
  }
})

app.post('/admin/update-order-status', async (req, res) => {
  const adminKey = req.headers['x-admin-key']
  if (!adminKey || adminKey !== process.env.ADMIN_API_KEY) {
    return res.status(401).json({ error: 'Unauthorized' })
  }

  const { orderId, newStatus } = req.body || {}
  if (!orderId || !newStatus) {
    return res.status(400).json({ error: 'orderId and newStatus are required' })
  }

  try {
    const orderRef = firestore.collection('orders').doc(orderId)
    const snap = await orderRef.get()
    if (!snap.exists) {
      return res.status(404).json({ error: 'Order not found' })
    }

    const updatePayload = {
      'order.status': newStatus,
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    }

    if (newStatus === 'confirmed') {
      updatePayload['order.confirmedAt'] = admin.firestore.FieldValue.serverTimestamp()
    }
    if (newStatus === 'shipped') {
      updatePayload['order.shippedAt'] = admin.firestore.FieldValue.serverTimestamp()
    }
    if (newStatus === 'delivered') {
      updatePayload['order.deliveredAt'] = admin.firestore.FieldValue.serverTimestamp()
    }
    if (newStatus === 'cancelled') {
      updatePayload['order.cancelledAt'] = admin.firestore.FieldValue.serverTimestamp()
    }

    await orderRef.update(updatePayload)

    const orderData = { id: snap.id, ...snap.data() }
    await notifyCustomerStatus(orderData, newStatus)

    return res.json({ ok: true })
  } catch (err) {
    console.error('❌ update-order-status error:', err)
    return res.status(500).json({ error: err?.message || 'Internal server error' })
  }
})

// ----------------------
// Start server
// ----------------------
app.listen(PORT, () => {
  console.log('✅ Stripe backend listening on http://localhost:' + PORT)
  console.log('✅ Allowed client origin:', CLIENT_URL)
  console.log(
    '✅ STRIPE_SECRET_KEY:',
    process.env.STRIPE_SECRET_KEY ? 'loaded' : 'missing'
  )
})
