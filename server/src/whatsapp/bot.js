import path from 'node:path'
import { fileURLToPath } from 'node:url'
import dotenv from 'dotenv'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
dotenv.config({ path: path.resolve(__dirname, '../../.env') })

import { S3Client, GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3'
import { prisma, getSetting } from '../db.js'
import { initiatePayment, normalizeMsisdn } from '../payments.js'
import { studentStats } from '../stats.js'
import { downloadMediaMessage } from '@sasa-dev/void-baileys/lib/Utils/messages.js'
import { gradeLongAnswer, generateExplanation } from '../groq.js'
import crypto from 'node:crypto'

const PAGE = 9
const LETTERS = ['A', 'B', 'C']
const clip = (s, n) => (s.length > n ? s.slice(0, n - 1) + '…' : s)
const qn4 = n => n * 4

const BUCKET = 'uploads'

let s3Client = null
function getS3Client() {
  if (!s3Client) {
    s3Client = new S3Client({
      region: 'us-east-2',
      endpoint: 'https://br-odd-fog-bd2gd6jh.storage.c-8.us-east-2.aws.neon.tech',
      credentials: {
        accessKeyId: 'nak_live_e25ccdca30e14da8a7c2f8e0a04ccf08',
        secretAccessKey: 'nsk_live_ef0b31c3a90ed11f79c971c33b0c5a53a20256d07628891cd995cd6dfd148ca6'
      },
      forcePathStyle: true
    })
  }
  return s3Client
}

async function fetchFromS3(key) {
  if (!key) return null
  const cmd = new GetObjectCommand({ Bucket: BUCKET, Key: key })
  const result = await getS3Client().send(cmd).catch(() => null)
  if (!result?.Body) return null
  return Buffer.from(await result.Body.transformToByteArray())
}

async function uploadToS3(buffer, mime, originalName = "image.png") {
  const filename = crypto.randomBytes(12).toString("hex") + "." + (mime?.split("/")[1] || "png")
  const cmd = new PutObjectCommand({
    Bucket: BUCKET,
    Key: filename,
    Body: buffer,
    ContentType: mime || "image/png"
  })
  await getS3Client().send(cmd)
  return filename
}

// In-memory cache of student answer image buffers, keyed by their storage key.
// Grading used to re-download every image from S3; if that second fetch fails the
// images silently vanish and the AI reports "student's answer is not provided".
// Keeping the freshly-uploaded buffer lets grading use it directly, with S3 as fallback.
const imageBufferCache = new Map()
function cacheImageBuffer(key, buffer, mime) {
  if (!key || !buffer) return
  imageBufferCache.set(key, { buffer, mime })
  if (imageBufferCache.size > 200) {
    const oldest = imageBufferCache.keys().next().value
    if (oldest) imageBufferCache.delete(oldest)
  }
}
function takeImageBuffer(key) {
  if (!key) return null
  const hit = imageBufferCache.get(key)
  if (hit) imageBufferCache.delete(key)
  return hit || null
}

function peekImageBuffer(key) {
  if (!key) return null
  return imageBufferCache.get(key) || null
}

// Extract an image media node from any message wrapper WhatsApp may use.
function extractImageMedia(msg) {
  const root = msg?.message
  if (!root) return null
  const candidates = [
    root,
    root.ephemeralMessage?.message,
    root.viewOnceMessage?.message,
    root.viewOnceMessageV2?.message,
    root.viewOnceMessageV2Extension?.message,
    root.documentWithCaptionMessage?.message,
    root.ephemeralMessage?.message?.documentWithCaptionMessage?.message,
    root.viewOnceMessageV2?.message?.documentWithCaptionMessage?.message
  ]
  for (const c of candidates) {
    if (!c || typeof c !== 'object') continue
    if (c.imageMessage) return c.imageMessage
    if (c.documentMessage && String(c.documentMessage.mimetype || '').startsWith('image/')) return c.documentMessage
  }
  return null
}

/* ---------- long question helpers ---------- */

function parseJsonSafe(v, fallback) {
  try { return JSON.parse(v || "") ?? fallback } catch { return fallback }
}

async function sendQuestionImage(ctx, jid, q, pageIndex, topicName, hideGetAnswer = false) {
  console.log('[sendQuestionImage] ENTER q.id:', q.id, 'pageIndex:', pageIndex, 'topicName:', topicName, 'jid:', jid, 'hideGetAnswer:', hideGetAnswer)
  const qImgs = parseJsonSafe(q.questionImages, [])
  console.log('[sendQuestionImage] qImgs count:', qImgs.length)
  if (!qImgs.length) {
    console.log('[sendQuestionImage] returning false — no question images')
    return false
  }
  const img = qImgs[pageIndex]
  console.log('[sendQuestionImage] img:', JSON.stringify(img))
  if (!img?.file) {
    console.log('[sendQuestionImage] returning false — no img.file')
    return false
  }
  const buffer = await fetchFromS3(img.file)
  console.log('[sendQuestionImage] buffer fetched:', buffer ? buffer.length + ' bytes' : 'null')
  if (!buffer) {
    console.log('[sendQuestionImage] returning false — no buffer from S3')
    return false
  }
  const mime = img.mime || "image/jpeg"
  const total = qImgs.length
  const caption = total > 1 ? "*" + topicName + "* - Question " + (pageIndex + 1) + " of " + total : "*" + topicName + "*"
  const buttonsList = []
  if (pageIndex > 0) buttonsList.push({ id: "qimg:" + q.id + ":" + (pageIndex - 1), text: "Previous" })
  if (pageIndex < total - 1) buttonsList.push({ id: "qimg:" + q.id + ":" + (pageIndex + 1), text: "Next" })
  buttonsList.push({ id: "submit_answer:" + q.id, text: "Submit Answer" })
  const hasModelAnswerImages = q.modelAnswerImages && parseJsonSafe(q.modelAnswerImages, []).length > 0
  const hasModelAnswerText = q.modelAnswer && q.modelAnswer.trim().length > 0
  if (!hideGetAnswer && q.type === "long" && (hasModelAnswerImages || hasModelAnswerText)) {
    buttonsList.push({ id: "get_answer:" + q.id + ":0", text: "Get Answer" })
  }
  buttonsList.push({ id: "explain:" + q.id, text: "Get Explanation" })
  await buttons(ctx, jid, caption, buttonsList)
  return true
}

async function sendModelAnswerImage(ctx, jid, q, pageIndex, topicName) {
  console.log('[sendModelAnswerImage] ENTER q.id:', q.id, 'pageIndex:', pageIndex, 'topicName:', topicName, 'jid:', jid)
  const aImgs = parseJsonSafe(q.modelAnswerImages, [])
  const hasImages = aImgs.length > 0
  const hasTextAnswer = q.modelAnswer && q.modelAnswer.trim().length > 0

  console.log('[sendModelAnswerImage] hasImages:', hasImages, 'hasTextAnswer:', hasTextAnswer, 'aImgs count:', aImgs.length)

  if (!hasImages && !hasTextAnswer) {
    console.log('[sendModelAnswerImage] returning false — no images and no text answer')
    return false
  }

  const buttonsList = []

  if (hasImages) {
    const img = aImgs[pageIndex]
    console.log('[sendModelAnswerImage] img:', JSON.stringify(img))
    if (!img?.file) {
      console.log('[sendModelAnswerImage] returning false — no img.file')
      return false
    }
    const buffer = await fetchFromS3(img.file)
    console.log('[sendModelAnswerImage] buffer fetched:', buffer ? buffer.length + ' bytes' : 'null')
    if (!buffer) {
      console.log('[sendModelAnswerImage] returning false — no buffer from S3')
      return false
    }
    const mime = img.mime || "image/jpeg"
    const total = aImgs.length
    const caption = total > 1 ? "*" + topicName + "* - Model Answer " + (pageIndex + 1) + " of " + total : "*" + topicName + "* - Model Answer"
    if (pageIndex > 0) buttonsList.push({ id: "get_answer:" + q.id + ":" + (pageIndex - 1), text: "Previous" })
    if (pageIndex < total - 1) buttonsList.push({ id: "get_answer:" + q.id + ":" + (pageIndex + 1), text: "Next" })

    if (hasTextAnswer && pageIndex === 0) {
      console.log('[sendModelAnswerImage] sending image with text caption')
      await ctx.sock.sendMessage(jid, { image: buffer, mimetype: mime, caption: caption + "\n\n📝 *Model Answer:*\n" + q.modelAnswer })
    } else {
      console.log('[sendModelAnswerImage] sending image only')
      await ctx.sock.sendMessage(jid, { image: buffer, mimetype: mime, caption: caption })
    }
  } else {
    console.log('[sendModelAnswerImage] sending text-only answer')
    const caption = "*" + topicName + "* - Model Answer"
    await text(ctx, jid, caption + "\n\n📝 *Model Answer:*\n" + q.modelAnswer)
  }

  console.log('[sendModelAnswerImage] sending buttons')
  buttonsList.push({ id: "submit_answer:" + q.id, text: "Submit Answer" })
  buttonsList.push({ id: "explain:" + q.id, text: "Get Explanation" })
  await buttons(ctx, jid, " ", buttonsList)
  console.log('[sendModelAnswerImage] returning true')
  return true
}

/* ---------- all-at-once image senders ---------- */

async function sendAllQuestionImages(ctx, jid, q, topicName, hideGetAnswer = false) {
  console.log('[sendAllQuestionImages] ENTER q.id:', q.id, 'topicName:', topicName, 'jid:', jid, 'hideGetAnswer:', hideGetAnswer)
  const qImgs = parseJsonSafe(q.questionImages, [])
  if (!qImgs.length) {
    console.log('[sendAllQuestionImages] returning false — no question images')
    return false
  }

  // Send all images in sequence
  for (let i = 0; i < qImgs.length; i++) {
    const img = qImgs[i]
    if (!img?.file) {
      console.log('[sendAllQuestionImages] skipping image', i, '— no file')
      continue
    }
    const buffer = await fetchFromS3(img.file)
    if (!buffer) {
      console.log('[sendAllQuestionImages] skipping image', i, '— no buffer from S3')
      continue
    }
    const mime = img.mime || "image/jpeg"
    const total = qImgs.length
    const caption = total > 1 ? `*${topicName}* - Question ${i + 1} of ${total}` : `*${topicName}*`
    try {
      await ctx.sock.sendMessage(jid, { image: buffer, mimetype: mime, caption })
    } catch (e) {
      console.error('[sendAllQuestionImages] image send failed:', e.message)
    }
  }

  // After all images, send the buttons
  const buttonsList = [{ id: "submit_answer:" + q.id, text: "Submit Answer" }]
  const hasModelAnswerImages = q.modelAnswerImages && parseJsonSafe(q.modelAnswerImages, []).length > 0
  const hasModelAnswerText = q.modelAnswer && q.modelAnswer.trim().length > 0
  if (!hideGetAnswer && q.type === "long" && (hasModelAnswerImages || hasModelAnswerText)) {
    buttonsList.push({ id: "get_answer:" + q.id, text: "Get Answer" })
  }
  buttonsList.push({ id: "explain:" + q.id, text: "Get Explanation" })
  buttonsList.push({ id: "next:" + q.id, text: "Next Question" })
  await buttons(ctx, jid, " ", buttonsList)
  console.log('[sendAllQuestionImages] returning true')
  return true
}

async function sendAllModelAnswerImages(ctx, jid, q, topicName) {
  console.log('[sendAllModelAnswerImages] ENTER q.id:', q.id, 'topicName:', topicName, 'jid:', jid)
  const aImgs = parseJsonSafe(q.modelAnswerImages, [])
  const hasImages = aImgs.length > 0
  const hasTextAnswer = q.modelAnswer && q.modelAnswer.trim().length > 0

  if (!hasImages && !hasTextAnswer) {
    console.log('[sendAllModelAnswerImages] returning false — no images and no text answer')
    return false
  }

  // Send all answer images
  if (hasImages) {
    for (let i = 0; i < aImgs.length; i++) {
      const img = aImgs[i]
      if (!img?.file) {
        console.log('[sendAllModelAnswerImages] skipping image', i, '— no file')
        continue
      }
      const buffer = await fetchFromS3(img.file)
      if (!buffer) {
        console.log('[sendAllModelAnswerImages] skipping image', i, '— no buffer from S3')
        continue
      }
      const mime = img.mime || "image/jpeg"
      const total = aImgs.length
      const caption = total > 1 ? `*${topicName}* - Model Answer ${i + 1} of ${total}` : `*${topicName}* - Model Answer`
      try {
        await ctx.sock.sendMessage(jid, { image: buffer, mimetype: mime, caption })
      } catch (e) {
        console.error('[sendAllModelAnswerImages] image send failed:', e.message)
      }
    }
  }

  // Send text answer if present (after images)
  if (hasTextAnswer) {
    await text(ctx, jid, `*${topicName}* - Model Answer\n\n📝 *Model Answer:*\n${q.modelAnswer}`)
  }

  // Send buttons
  const buttonsList = [
    { id: "submit_answer:" + q.id, text: "Submit Answer" },
    { id: "explain:" + q.id, text: "Get Explanation" },
    { id: "next:" + q.id, text: "Next Question" }
  ]
  await buttons(ctx, jid, " ", buttonsList)
  console.log('[sendAllModelAnswerImages] returning true')
  return true
}

/* ---------- inbound parsing ---------- */

export function parseIncoming(msg) {
  let m = msg.message
  if (!m) return null
  m = m.ephemeralMessage?.message || m.viewOnceMessage?.message || m.documentWithCaptionMessage?.message || m

  console.log('[parseIncoming] raw message keys:', Object.keys(m || {}))
  console.log('[parseIncoming] full message:', JSON.stringify(m).slice(0, 2000))

  if (m.buttonsResponseMessage) {
    console.log('[parseIncoming] buttonsResponseMessage:', m.buttonsResponseMessage.selectedButtonId, m.buttonsResponseMessage.selectedDisplayText)
    return { id: m.buttonsResponseMessage.selectedButtonId, text: m.buttonsResponseMessage.selectedDisplayText || '' }
  }
  if (m.templateButtonReplyMessage) {
    console.log('[parseIncoming] templateButtonReplyMessage:', m.templateButtonReplyMessage.selectedId, m.templateButtonReplyMessage.selectedDisplayText)
    return { id: m.templateButtonReplyMessage.selectedId, text: m.templateButtonReplyMessage.selectedDisplayText || '' }
  }
  if (m.listResponseMessage) {
    console.log('[parseIncoming] listResponseMessage:', m.listResponseMessage.singleSelectReply?.selectedRowId, m.listResponseMessage.title)
    return { id: m.listResponseMessage.singleSelectReply?.selectedRowId, text: m.listResponseMessage.title || '' }
  }
  if (m.interactiveResponseMessage) {
    const ir = m.interactiveResponseMessage
    let id
    try {
      id = JSON.parse(ir.nativeFlowResponseMessage?.paramsJson || '{}').id
    } catch (e) {
      console.log('[parseIncoming] interactiveResponse parse error:', e.message)
    }
    console.log('[parseIncoming] interactiveResponse id:', id, 'text:', ir.body?.text)
    return { id, text: ir.body?.text || '' }
  }
  const text = m.conversation || m.extendedTextMessage?.text || ''
  console.log('[parseIncoming] text message:', text.trim())
  return { id: null, text: text.trim() }
}

/* ---------- students ---------- */

async function upsertStudent({ phone, jid, name, sessionId }) {
  let s = await prisma.student.findUnique({ where: { phone } })
  if (!s) {
    s = await prisma.student.create({
      data: { phone, name: name || '', jid, sessionId }
    })
  } else {
    s = await prisma.student.update({
      where: { id: s.id },
      data: { 
        jid, 
        sessionId, 
        lastSeen: new Date(),
        name: s.name === '' ? name || '' : s.name
      }
    })
  }
  return s
}

const getState = (s) => { try { return JSON.parse(s.state || '{}') } catch { return {} } }
const setState = (s, state) => prisma.student.update({ where: { id: s.id }, data: { state: JSON.stringify(state) } })
const fresh = (s) => prisma.student.findUnique({ where: { id: s.id } })
const exhausted = async (s) => !s.premium && s.trialsUsed >= await trialLimit()
const hasAttempted = async (sid, qid) => !!await prisma.attempt.findFirst({ where: { studentId: sid, questionId: qid } })

const money = async (n) => `${await getSetting('currency')} ${Number(n).toLocaleString('en-US')}`
const trialLimit = async () => Number(await getSetting('trial_limit'))
const premiumPrice = async () => Number(await getSetting('premium_price'))
const welcomeMessage = async () => String(await getSetting('welcome_message'))
const botName = async () => String(await getSetting('bot_name'))

// A topic purchase grants access while it is permanent or its expiry is still in the future.
const topicAccessActive = (p) => !!p && (p.plan === 'permanent' || (p.expiresAt && p.expiresAt > new Date()))
const isTopicUnlocked = async (s, topicId) => {
  if (s.premium) return true
  const p = await prisma.topicPurchase.findFirst({ where: { studentId: s.id, topicId } })
  return topicAccessActive(p)
}

/* ---------- outbound helpers ---------- */

const text = (ctx, jid, body) => { console.log('[text] sending to', jid, ':', body.slice(0, 200)); return ctx.sock.sendMessage(jid, { text: body }) }

/* Send typing indicator immediately so user knows bot is alive */
const sendTyping = (ctx, jid) => ctx.sock.sendPresenceUpdate('composing', jid)

/* Mark message as seen (blue ticks) */
const markSeen = (ctx, msg) => ctx.sock.sendPresenceUpdate('read', msg.key.remoteJid, msg.key.id, msg.key.fromMe ? 'sender' : 'recipient')

async function buttons(ctx, jid, body, list, footer) {
  console.log('[buttons] sending to', jid, 'list:', list.map(b => b.id), 'body:', body.slice(0, 100))
  try {
    await ctx.x.sendButton(jid, { text: body, footer, buttons: list.map((b) => ({ id: b.id, text: clip(b.text, 20) })) })
    console.log('[buttons] sendButton OK')
  } catch (err) {
    console.error('[bot] buttons failed, using text fallback:', err.message)
    await text(ctx, jid, `${body}\n\n${list.map((b) => `• ${b.text}`).join('\n')}`)
  }
}

async function pagedList(ctx, jid, { title, body, button, items, prefix, page, moreId, extraRows = [] }) {
  const start = page * PAGE
  const slice = items.slice(start, start + PAGE)
  const rows = slice.map((i) => ({ title: clip(i.title, 24), description: i.description ? clip(i.description, 72) : undefined, rowId: `${prefix}:${i.id}` }))
  if (start + PAGE < items.length) rows.push({ title: '➡️ More', description: 'Show more options', rowId: `${moreId}:${page + 1}` })
  else rows.push(...extraRows)
  try {
    await ctx.x.sendList(jid, { title, text: body, buttonText: button, sections: [{ title: clip(title, 24), rows: rows.slice(0, 10) }] })
  } catch (err) {
    console.error('[bot] list failed, using text fallback:', err.message)
    await text(ctx, jid, `${body}\n\n${slice.map((i, n) => `${n + 1}. ${i.title}`).join('\n')}\n\n(Interactive lists aren't supported on your WhatsApp version. Type "menu" to retry.)`)
  }
}

async function sendHeaderImage(ctx, jid, topic) {
  if (!topic?.headerImage) return
  const buffer = await fetchFromS3(topic.headerImage)
  if (buffer) {
    const mime = topic.headerMime || 'image/jpeg'
    try {
      await ctx.sock.sendMessage(jid, { image: buffer, mimetype: mime, caption: `*${topic.name}*` })
    } catch (e) {
      console.error('[bot] header image send failed:', e.message)
    }
  }
}

function buildTopicTree(topics, parentId = null) {
  return topics.filter(t => t.parentId === parentId).map(t => ({
    id: t.id,
    title: t.name,
    qn: t.questionCount || 0,
    headerImage: t.headerImage,
    headerMime: t.headerMime,
    children: buildTopicTree(topics, t.id)
  }))
}

function flattenTopics(topics) {
  const flat = []
  const traverse = (list, depth = 0) => {
    for (const t of list) {
      flat.push({ ...t, depth })
      if (t.children?.length) traverse(t.children, depth + 1)
    }
  }
  traverse(topics)
  return flat
}

/* ---------- flow ---------- */

async function showMenu(ctx, s, jid, { greet = false, page = 0 } = {}) {
  const courses = await prisma.course.findMany({
    orderBy: { name: 'asc' },
  })
  
  const coursesWithCount = courses
    .map((c) => {
      const qn = c.questionCount || 0
      const mqn = qn4(qn)
      return { 
        id: c.id, 
        name: c.name, 
        title: c.name, 
        description: c.description,
        buttonLabel: c.buttonLabel,
        qn: mqn,
        fullDescription: `${mqn} question${mqn === 1 ? '' : 's'}${c.description ? ' · ' + c.description : ''}` 
      }
    })
    // Show all levels, even empty ones
    .filter((c) => true)
  
  await setState(s, {})
  if (greet) {
    const name = (s.name || '').split(' ')[0]
    const welcome = (await welcomeMessage())
    .replaceAll('{bot}', await botName())
    .replaceAll('{trials}', String(await trialLimit()));
    await text(ctx, jid, `Hello${name ? ' ' + name : ''} 👋\n\n${welcome}`)
  }
  if (!coursesWithCount.length) return text(ctx, jid, 'No levels are available yet. Please check back soon.')
  const status = s.premium ? '⭐ Premium — unlimited practice' : `🎁 Free trial: ${Math.max(0, await trialLimit() - s.trialsUsed)} of ${await trialLimit()} questions left`
  const extraRows = s.premium ? [] : [{ title: '⭐ Go Premium', description: 'Unlock all topics', rowId: 'go_premium' }]
  await pagedList(ctx, jid, {
    title: 'Levels', body: `${await getSetting('menu_header')}${(await getSetting('menu_description')) ? '\n' + await getSetting('menu_description') : ''}\n${status}\n\nType *rank* any time to see your ranking.`,
    button: 'Choose', items: coursesWithCount.map(c => ({ id: c.id, title: c.name, description: c.fullDescription })), prefix: 'course', page, moreId: 'courses',
    extraRows,
  })
}

async function showTopics(ctx, s, jid, courseId, parentId = null, page = 0) {
  const course = await prisma.course.findUnique({ where: { id: courseId } })
  if (!course) return showMenu(ctx, s, jid)
  
  const allTopics = await prisma.topic.findMany({
    where: { courseId },
    orderBy: { name: 'asc' },
    include: { _count: { select: { questions: true } } }
  })
  
  // Fetch purchased topic IDs for this student (active = permanent or not expired)
  const purchases = await prisma.topicPurchase.findMany({
    where: { studentId: s.id },
    select: { topicId: true, plan: true, expiresAt: true }
  })
  const purchasedTopicIds = new Set(purchases.filter(topicAccessActive).map((p) => p.topicId))
  
  const tree = buildTopicTree(allTopics, parentId)
  
  const parentTopic = parentId ? await prisma.topic.findUnique({ where: { id: parentId } }) : null
  const title = parentTopic ? parentTopic.name : course.name
  const backId = parentTopic ? `topic_parent:${parentTopic.parentId}:${parentTopic.courseId}` : 'menu'
  const backLabel = parentTopic ? `⬅️ ${parentTopic.name}` : '⬅️ All levels'
  
  // Send header image if this is a parent topic view
  if (parentTopic && parentTopic.headerImage) {
    await sendHeaderImage(ctx, jid, parentTopic)
  }
  
  if (!tree.length) { 
    await text(ctx, jid, `*${title}* has no submenus yet.`); 
    return parentTopic ? showTopics(ctx, s, jid, courseId, parentTopic.parentId) : showMenu(ctx, s, jid) 
  }
  
  await setState(s, { courseId, parentTopicId: parentId })
  
  // Build items: show children as submenus (navigable) or as topics with questions (leaf)
  const items = tree.map(t => {
    const hasChildren = t.children && t.children.length > 0
    const hasQuestions = t.qn > 0
    const mqn = qn4(t.qn)
    const isLocked = t.locked && !purchasedTopicIds.has(t.id) && !s.premium
    let computed
    if (hasChildren) {
      computed = `${t.children.length} submenu${t.children.length === 1 ? '' : 's'}${hasQuestions ? ` · ${mqn} question${mqn === 1 ? '' : 's'}` : ''}`
    } else if (hasQuestions) {
      if (isLocked) {
        const parts = []
        if (t.dailyPrice > 0) parts.push(`${t.dailyPrice}/day`)
        if (t.weeklyPrice > 0) parts.push(`${t.weeklyPrice}/week`)
        if (t.monthlyPrice > 0) parts.push(`${t.monthlyPrice}/month`)
        computed = parts.length ? `🔒 Locked · ${parts.join(' · ')} UGX` : '🔒 Locked'
      } else {
        computed = `${mqn} question${mqn === 1 ? '' : 's'}`
      }
    } else {
      computed = ''
    }
    return {
      id: t.id,
      title: t.title,
      description: t.description && t.description.trim() ? t.description : computed,
      isParent: hasChildren
    }
  })
  
  // Build extra rows: back + go premium for non-premium
  const extraRows = [{ title: backLabel, description: 'Go back', rowId: backId }]
  extraRows.push({ title: '🏠 Main Menu', description: 'Back to main menu', rowId: 'menu' })
  if (!s.premium) {
    extraRows.push({ title: '⭐ Go Premium', description: 'Unlock all topics', rowId: 'go_premium' })
  }
  
  await pagedList(ctx, jid, {
    title: clip(title, 24), body: `*${title}*\n${parentTopic?.description || course?.description || await getSetting('menu_header')}${(await getSetting('menu_description')) ? '\n' + await getSetting('menu_description') : ''}`, button: parentTopic?.buttonLabel || course?.buttonLabel || 'Choose',
    items: items.map(i => ({ id: i.id, title: i.title, description: i.description })),
    prefix: 'topic', page, moreId: `topics:${courseId}:${parentId || 'root'}`,
    extraRows,
  })
}

async function pickQuestion(s, topicId) {
  const questions = await prisma.question.findMany({
    where: { topicId },
    orderBy: { createdAt: 'asc' }
  })
  if (!questions.length) return { q: null }
  const state = getState(s)
  const sessionSeen = new Set(state.sessionSeen || [])
  const dbAttempts = await prisma.attempt.findMany({
    where: { studentId: s.id },
    select: { questionId: true }
  })
  const dbSeen = new Set(dbAttempts.map((r) => r.questionId))
  const allSeen = new Set([...sessionSeen, ...dbSeen])
  const unseen = questions.find((q) => !allSeen.has(q.id))
  if (unseen) return { q: unseen }
  return { q: questions[0], completed: true }
}

async function sendPaywall(ctx, s, jid) {
  await setState(s, { step: 'paywall' })
  const premiumPrice = await getSetting('premium_price')
  const dailyPrice = await getSetting('daily_price')
  await buttons(ctx, jid,
    `🔒 You've used all *${await trialLimit()} free trial questions*.\n\nChoose an access plan:\n• 💎 Premium (unlimited): ${await money(Number(premiumPrice))}\n• 📅 Daily access: ${await money(Number(dailyPrice))}`,
    [
      { id: 'pay_premium', text: `💎 Premium ${await money(Number(premiumPrice))}` },
      { id: 'pay_daily', text: `📅 Daily ${await money(Number(dailyPrice))}` }
    ], 'Pay securely with MTN or Airtel Money')
}

async function serveQuestion(ctx, s, jid, q, { completed = false } = {}) {
  s = await fresh(s)
  if (!q) return text(ctx, jid, 'There are no questions in this topic yet.')
  if (await exhausted(s)) return sendPaywall(ctx, s, jid)
  const topic = await prisma.topic.findUnique({ where: { id: q.topicId }, select: { id: true, name: true, courseId: true } })
  const state = getState(s)
  const sessionSeen = [...(state.sessionSeen || []), q.id]
  await setState(s, { step: 'answering', courseId: topic.courseId, topicId: topic.id, questionId: q.id, sessionSeen })

  // Send question header image if present
  if (q.headerImage) {
    const buffer = await fetchFromS3(q.headerImage)
    if (buffer) {
      const mime = q.headerMime || 'image/jpeg'
      try {
        await ctx.sock.sendMessage(jid, { image: buffer, mimetype: mime, caption: '*' + topic.name + '*' })
      } catch (e) {
        console.error('[bot] question header image send failed:', e.message)
      }
    }
  }

  if (q.documentFile) {
    const buffer = await fetchFromS3(q.documentFile)
    if (buffer) {
      const mime = q.documentMime || 'application/octet-stream'
      const content = mime.startsWith('image/')
        ? { image: buffer, caption: q.documentName || '' }
        : { document: buffer, mimetype: mime, fileName: q.documentName || q.documentFile }
      await ctx.sock.sendMessage(jid, content).catch((e) => console.error('[bot] document send failed:', e.message))
    }
  }

  // Long/image questions: send all question image pages at once
  if (q.type === 'long') {
    const qImgs = parseJsonSafe(q.questionImages, [])
    const alreadyAttempted = await hasAttempted(s.id, q.id)
    const hideGetAnswer = completed || alreadyAttempted
    if (qImgs.length > 0) {
      await sendAllQuestionImages(ctx, jid, q, topic.name, hideGetAnswer)
      return
    }
    // Text-only long question: show text with submit/get answer/explanation buttons
    const body = (completed ? 'You have answered every question in this topic - cycling through them again.\n\n' : '') + '*' + topic.name + '*\n\n' + (q.text || '(Image question)')
    const btns = [{ id: 'submit_answer:' + q.id, text: 'Submit Answer' }]
    const hasModelAnswerImages = q.modelAnswerImages && parseJsonSafe(q.modelAnswerImages, []).length > 0
    const hasModelAnswerText = q.modelAnswer && q.modelAnswer.trim().length > 0
    if (!hideGetAnswer && (hasModelAnswerImages || hasModelAnswerText)) btns.push({ id: 'get_answer:' + q.id, text: 'Get Answer' })
    btns.push({ id: 'explain:' + q.id, text: 'Get Explanation' })
    btns.push({ id: 'next:' + q.id, text: 'Next Question' })
    const footer = s.premium ? 'Premium' : 'Trial ' + Math.min(s.trialsUsed + (alreadyAttempted ? 0 : 1), await trialLimit()) + ' of ' + await trialLimit()
    await buttons(ctx, jid, body, btns, footer)
    return
  }

  // Objective questions (existing flow)
  const opts = JSON.parse(q.options || '[]')
  const note = completed ? 'You have answered every question in this topic - cycling through them again.\n\n' : ''
  const body = note + '*' + topic.name + '*\n\n' + q.text
  const footer = s.premium ? 'Premium' : 'Trial ' + Math.min(s.trialsUsed + (await hasAttempted(s.id, q.id) ? 0 : 1), await trialLimit()) + ' of ' + await trialLimit()
  await buttons(ctx, jid, body, opts.map((o, i) => ({ id: 'ans:' + q.id + ':' + i, text: LETTERS[i] + '. ' + o })), footer)
}



async function handleAnswer(ctx, s, jid, qid, idx) {
  const q = await prisma.question.findUnique({ where: { id: qid } })
  if (!q) return showMenu(ctx, s, jid)
  const opts = JSON.parse(q.options || '[]')
  if (!(idx >= 0 && idx < opts.length)) return
  if (await exhausted(await fresh(s)) && !(await hasAttempted(s.id, qid))) return sendPaywall(ctx, s, jid)

  const first = !(await hasAttempted(s.id, qid))
  const correct = idx === q.correct
  await prisma.attempt.create({
    data: { studentId: s.id, questionId: qid, selected: idx, isCorrect: correct }
  })
  if (first && !s.premium) await prisma.student.update({ where: { id: s.id }, data: { trialsUsed: { increment: 1 } } })
  s = await fresh(s)
  await setState(s, { ...getState(s), step: 'feedback', questionId: qid })

  const done = await exhausted(s)
  const head = correct
    ? `✅ *Correct!* ${LETTERS[idx]}. ${opts[idx]} is the right answer.`
    : `❌ *Wrong answer.* You chose ${LETTERS[idx]}. ${opts[idx]}.\nTap *Explain* to see the correct answer and why, or *Re-attempt* to try again.`
  const btns = done
    ? [{ id: `explain:${qid}`, text: 'Explain' }]
    : correct
      ? [{ id: `explain:${qid}`, text: 'Explain' }, { id: `next:${qid}`, text: 'Next question' }, { id: `retry:${qid}`, text: 'Re-attempt' }]
      : [{ id: `retry:${qid}`, text: 'Re-attempt' }, { id: `explain:${qid}`, text: 'Explain' }, { id: `next:${qid}`, text: 'Next question' }]
  await buttons(ctx, jid, head, btns)
  if (done) await sendPaywall(ctx, s, jid)
}

async function handleExplain(ctx, s, jid, qid) {
  const q = await prisma.question.findUnique({ where: { id: qid } })
  if (!q) return showMenu(ctx, s, jid)
  
  // Long questions: use AI to generate explanation
  if (q.type === 'long') {
    await sendTyping(ctx, jid)
    const qImgs = parseJsonSafe(q.questionImages, [])
    const aImgs = parseJsonSafe(q.modelAnswerImages, [])
    const qImgBuffers = []
    for (const img of qImgs) {
      const buf = await fetchFromS3(img.file)
      if (buf) qImgBuffers.push({ buffer: buf, mime: img.mime || 'image/jpeg' })
    }
    const aImgBuffers = []
    for (const img of aImgs) {
      const buf = await fetchFromS3(img.file)
      if (buf) aImgBuffers.push({ buffer: buf, mime: img.mime || 'image/jpeg' })
    }
    const explanation = await generateExplanation({
      questionText: q.text || '',
      questionImages: qImgBuffers,
      modelAnswer: q.modelAnswer || '',
      modelAnswerImages: aImgBuffers
    })
    const body = '💡 *Explanation*\n\n' + explanation
    s = await fresh(s)
    if (await exhausted(s)) { await text(ctx, jid, body); return sendPaywall(ctx, s, jid) }
    await buttons(ctx, jid, body, [{ id: 'submit_answer:' + q.id, text: 'Submit Answer' }, { id: 'next:' + q.id, text: 'Next question' }, { id: 'retry:' + q.id, text: 'Re-attempt' }])
    return
  }
  
  // Objective questions (existing flow)
  const opts = JSON.parse(q.options || '[]')
  const body = '💡 *Explanation*\n\n' + q.text + '\n\n✅ Correct answer: *' + LETTERS[q.correct] + '. ' + opts[q.correct] + '*\n\n' + (q.explanation?.trim() || 'No explanation has been added for this question yet.')
  s = await fresh(s)
  if (await exhausted(s)) { await text(ctx, jid, body); return sendPaywall(ctx, s, jid) }
  await buttons(ctx, jid, body, [{ id: 'next:' + qid, text: 'Next question' }, { id: 'retry:' + qid, text: 'Re-attempt' }])
}


async function handleSubmitAnswer(ctx, s, jid, qid) {
  const q = await prisma.question.findUnique({ where: { id: qid } })
  if (!q) return showMenu(ctx, s, jid)
  await setState(s, { step: 'awaiting_answer_image_1', questionId: qid, studentAnswerImages: [], studentAnswerText: '' })
  await text(ctx, jid, '📸 Please take a photo of your answer and send it here (page 1 of 3 — first image is required). You can also type your answer as text.')
}


async function handleStudentAnswer(ctx, s, jid, msg, qid) {
  console.log('[bot] handleStudentAnswer called, qid:', qid)
  const q = await prisma.question.findUnique({ where: { id: qid } })
  if (!q) return showMenu(ctx, s, jid)
  
  const state = getState(s)
  console.log('[bot] state:', JSON.stringify(state))
  const currentStep = state.step || ''
  const isAwaitingImage = currentStep.startsWith('awaiting_answer_image_')
  
  if (!isAwaitingImage) {
    await buttons(ctx, jid, 'Please use the "Submit Answer" button first.', [{ id: 'topic:' + q.topicId, text: 'Cancel ❌' }])
    return
  }
  
  await sendTyping(ctx, jid)
  
  const imageNum = parseInt(currentStep.split('_').pop()) || 1
  const studentAnswerImages = state.studentAnswerImages || []
  let studentAnswerText = state.studentAnswerText || ''
  console.log('[bot] loaded images:', studentAnswerImages.length, 'text:', studentAnswerText)
  
  // Handle image message (plain image, document image, or wrapped)
  const imgMsg = extractImageMedia(msg)
  if (imgMsg) {
    console.log('[bot] image message detected')
    try {
      const buffer = await downloadMediaMessage(msg, 'buffer', {}, { logger: console, reuploadRequest: ctx.sock.reuploadRequest })
      if (!buffer || !buffer.length) throw new Error('empty media buffer')
      const mime = imgMsg.mimetype || 'image/jpeg'
      let file = null
      try {
        file = await uploadToS3(buffer, mime)
      } catch (e) {
        console.error('[bot] S3 upload failed, keeping buffer in memory only:', e.message)
      }
      if (!file) file = 'local_' + crypto.randomBytes(8).toString('hex') + '.' + (mime.split('/')[1] || 'jpg')
      // Cache the buffer so grading does not depend on a second S3 download.
      cacheImageBuffer(file, buffer, mime)
      studentAnswerImages.push({ file, mime, name: 'answer_' + Date.now() + '.jpg' })
      console.log('[bot] image captured, total:', studentAnswerImages.length)
    } catch (e) {
      console.error('[bot] failed to download student answer image:', e.message)
      await text(ctx, jid, 'Failed to download your image. Please try again.')
      return
    }
  }
  
  // Handle text message (append to answer text)
  const input = parseIncoming(msg)
  console.log('[bot] parseIncoming result:', JSON.stringify(input))
  // Ignore button display text - only process actual user text/image messages
  const isButtonResponse = !!input?.id
  if (!isButtonResponse && input?.text) {
    const txt = input.text.trim()
    console.log('[bot] input text:', txt)
    if (txt && !['done', 'finish', 'submit'].includes(txt.toLowerCase())) {
      studentAnswerText = studentAnswerText ? studentAnswerText + '\n' + txt : txt
    }
  }
  
  // Check if student wants to finish (typed "done" or reached max images)
  // Only check for text commands if NOT a button response
  const wantsToFinish = !isButtonResponse && input?.text?.toLowerCase()?.includes('done') || 
                        !isButtonResponse && input?.text?.toLowerCase()?.includes('finish') || 
                        !isButtonResponse && input?.text?.toLowerCase()?.includes('submit') ||
                        studentAnswerImages.length >= 3
  console.log('[bot] wantsToFinish:', wantsToFinish, 'images:', studentAnswerImages.length)
  
  // Enforce: at least 1 image is mandatory before submission
  if ((wantsToFinish || studentAnswerImages.length >= 3) && studentAnswerImages.length === 0) {
    await text(ctx, jid, '❌ You must submit at least 1 image of your answer before finishing. Please send a photo of your work.')
    return
  }
  
  if (wantsToFinish || studentAnswerImages.length >= 3) {
    // Proceed to grading
    console.log('[bot] proceeding to grading with', studentAnswerImages.length, 'images')
    await gradeAndSendResult(ctx, s, jid, q, studentAnswerText, studentAnswerImages)
    return
  }
  
  // Ask for next image
  const nextNum = imageNum + 1
  if (nextNum <= 3) {
    await setState(s, { 
      ...state, 
      step: 'awaiting_answer_image_' + nextNum, 
      studentAnswerImages, 
      studentAnswerText 
    })
    const btns = [
      { id: 'finish_answer:' + qid, text: 'Done ✅' }
    ]
    const optional = imageNum >= 1 ? ' (optional)' : ''
    await buttons(ctx, jid, 
      '📸 Page ' + imageNum + ' received. Send page ' + nextNum + optional + ' or tap "Done" to submit.', 
      btns
    )
  } else {
    // Max reached, auto-grade
    await gradeAndSendResult(ctx, s, jid, q, studentAnswerText, studentAnswerImages)
  }
}


async function gradeAndSendResult(ctx, s, jid, q, studentAnswerText, studentAnswerImages) {
  await sendTyping(ctx, jid)
  
  // Fetch question images
  const qImgs = parseJsonSafe(q.questionImages, [])
  const qImgBuffers = []
  for (const img of qImgs) {
    const buf = await fetchFromS3(img.file)
    if (buf) qImgBuffers.push({ buffer: buf, mime: img.mime || 'image/jpeg' })
  }
  
  // Fetch model answer images
  const aImgs = parseJsonSafe(q.modelAnswerImages, [])
  const aImgBuffers = []
  for (const img of aImgs) {
    const buf = await fetchFromS3(img.file)
    if (buf) aImgBuffers.push({ buffer: buf, mime: img.mime || 'image/jpeg' })
  }
  
  // Fetch student answer images (prefer freshly-cached buffers, fall back to S3)
  const studentImgBuffers = []
  for (const img of studentAnswerImages) {
    console.log('[bot] grading: looking for student image:', img.file)
    const cached = peekImageBuffer(img.file)
    const buf = cached ? cached.buffer : await fetchFromS3(img.file)
    if (buf && buf.length) {
      studentImgBuffers.push({ buffer: buf, mime: cached?.mime || img.mime || 'image/jpeg' })
      console.log('[bot] grading: got student image, size:', buf.length)
    } else {
      console.error('[bot] student answer image missing (cache + S3):', img.file)
    }
  }
  console.log('[bot] grading with', studentImgBuffers.length, 'student images')

  // Grade with AI (include question explanation + question images)
  const { score, feedback } = await gradeLongAnswer({
    questionText: q.text || '',
    questionImages: qImgBuffers,
    modelAnswer: q.modelAnswer || '',
    modelAnswerImages: aImgBuffers,
    studentAnswerText: studentAnswerText,
    studentAnswerImages: studentImgBuffers,
    explanation: q.explanation || ''
  })
  
  // Save attempt
  const attempt = await prisma.attempt.create({
    data: {
      studentId: s.id,
      questionId: q.id,
      selected: -1,
      isCorrect: score >= 50,
      answerText: studentAnswerText || null,
      answerImages: studentAnswerImages.length ? JSON.stringify(studentAnswerImages) : null,
      answerMime: studentAnswerImages[0]?.mime || null,
      score,
      feedback,
      graded: true
    }
  })
  
  if (!s.premium) {
    const first = !(await hasAttempted(s.id, q.id))
    if (first) await prisma.student.update({ where: { id: s.id }, data: { trialsUsed: { increment: 1 } } })
  }
  
  // Clear awaiting state
  await setState(s, { ...getState(s), step: 'feedback', questionId: q.id, studentAnswerImages: [], studentAnswerText: '' })
  
  // Send result
  const isCorrect = score >= 50
  const head = isCorrect 
    ? '✅ *Correct!* Your answer scored ' + score + '%.'
    : '❌ *Needs improvement.* Your answer scored ' + score + '%.'
  const body = head + '\n\n📝 *Feedback:* ' + feedback
  
  s = await fresh(s)
  const done = await exhausted(s)
  const btns = done
    ? [{ id: 'explain:' + q.id, text: 'Get Explanation' }]
    : isCorrect
      ? [{ id: 'explain:' + q.id, text: 'Get Explanation' }, { id: 'next:' + q.id, text: 'Next question' }, { id: 'retry:' + q.id, text: 'Re-attempt' }]
      : [{ id: 'retry:' + q.id, text: 'Re-attempt' }, { id: 'explain:' + q.id, text: 'Get Explanation' }, { id: 'next:' + q.id, text: 'Next question' }]
  await buttons(ctx, jid, body, btns)
  if (done) await sendPaywall(ctx, s, jid)
}



async function handleRank(ctx, s, jid) {
  const { me, total, top } = await studentStats(s.id)
  if (!me) return text(ctx, jid, '📊 You have not answered any questions yet. Say *hi* to pick a course and start!')
  const left = s.premium ? 'Premium (unlimited)' : `${Math.max(0, await trialLimit() - s.trialsUsed)} free question(s) left`
  await text(ctx, jid,
    `📊 *Your Performance*\n\n` +
    `📝 Questions attempted: *${me.attempted}*\n` +
    `✅ Answered correctly: *${me.correct}*\n` +
    `🎯 Accuracy: *${me.accuracy}%* (${me.correct_attempts} of ${me.total_attempts} attempts)\n` +
    `🎁 Access: ${left}\n\n` +
    `Say *hi* to keep practising.`)
}

async function startPayment(ctx, s, jid, msisdn, topicId, plan) {
  try {
    const { amount, currency } = await initiatePayment({ student: s, msisdn, topicId, plan })
    await setState(s, { step: 'awaiting_payment' })
    await text(ctx, jid, `📲 A mobile money prompt for *${currency} ${amount.toLocaleString('en-US')}* has been sent to *${msisdn}*.\n\nApprove it on your phone with your PIN. I'll unlock your account the moment it's confirmed.`)
  } catch (err) {
    console.error('[bot] payment failed:', err.message)
    await setState(s, { step: 'paywall' })
    await buttons(ctx, jid, "⚠️ We couldn't start that payment. Please try again in a moment.", [{ id: 'pay', text: 'Mobile Money Pay' }])
  }
}

/* ---------- entry point ---------- */

const queues = new Map()

export function handleMessage(ctx, msg) {
  const jid = msg.key.remoteJid
  if (!jid || msg.key.fromMe || jid.endsWith('@g.us') || jid === 'status@broadcast' || jid.endsWith('@newsletter') || jid.endsWith('@broadcast')) return
  console.log('[handleMessage] jid:', jid, 'msg.key:', JSON.stringify(msg.key))
  console.log('[handleMessage] raw msg.message:', JSON.stringify(msg.message).slice(0, 3000))
  const prev = queues.get(jid) || Promise.resolve()
  const next = prev.then(() => process(ctx, msg, jid)).catch((e) => console.error('[bot] error:', e)).finally(() => { if (queues.get(jid) === next) queues.delete(jid) })
  queues.set(jid, next)
}

async function process(ctx, msg, jid) {
  /* Immediately show typing indicator so user knows bot is responding */
  sendTyping(ctx, jid)
  /* Mark message as seen (blue ticks) */
  markSeen(ctx, msg)

  const input = parseIncoming(msg)
  if (!input) return
  const realJid = msg.key.remoteJidAlt || msg.key.senderPn || jid
  const phone = realJid.split('@')[0].split(':')[0]
  let s = await upsertStudent({ phone, jid, name: msg.pushName, sessionId: ctx.sessionId })
  if (s.banned) {
    await text(ctx, jid, 'Your account has been suspended. Please contact support if you think this is a mistake.')
    return
  }
  const state = getState(s)
  const { id } = input
  const raw = (input.text || '').trim()
  const lower = raw.toLowerCase()

  console.log('[process] phone:', phone, 'id:', id, 'raw:', JSON.stringify(raw), 'state.step:', state.step)

  if (id) {
    const [kind, a, b, c] = id.split(':')
    console.log('[process] button kind:', kind, 'a:', a, 'b:', b, 'c:', c)
    switch (kind) {
      case 'menu': return showMenu(ctx, s, jid)
      case 'courses': return showMenu(ctx, s, jid, { page: Number(a) || 0 })
      case 'course': return showTopics(ctx, s, jid, a)
      case 'go_premium': {
        const price = await getSetting('premium_price')
        await text(ctx, jid, `💳 Premium: *${await money(Number(price))}*\n\nReply with the mobile money number to charge (e.g. 0771234567), or reply *same* to use this WhatsApp number.`)
        await setState(s, { step: 'await_msisdn' })
        return
      }
      case 'topic_access': {
        const topic = await prisma.topic.findUnique({ where: { id: a } })
        if (!topic) return showMenu(ctx, s, jid)
        const plan = ['daily', 'weekly', 'monthly'].includes(b) ? b : 'monthly'
        const amount = plan === 'daily' ? topic.dailyPrice : plan === 'weekly' ? topic.weeklyPrice : topic.monthlyPrice
        const planLabel = plan === 'daily' ? '1 day' : plan === 'weekly' ? '1 week' : '1 month'
        await setState(s, { step: 'await_msisdn', pendingTopicId: topic.id, pendingPlan: plan })
        return text(ctx, jid, `💳 *${topic.name}* — ${planLabel} access: *${await money(amount)}*\n\nReply with the mobile money number to charge (e.g. 0771234567), or reply *same* to use this WhatsApp number.`)
      }
      case 'topics': return showTopics(ctx, s, jid, a, b || null, Number(c) || 0)
      case 'topic_parent': return showTopics(ctx, s, jid, b, a || null)
      case 'topic': {
        const topic = await prisma.topic.findUnique({ 
          where: { id: a }, 
          include: { _count: { select: { questions: true } } } 
        })
        if (!topic) return showMenu(ctx, s, jid)
        const childrenCount = await prisma.topic.count({ where: { parentId: a } })
        if (childrenCount > 0) {
          const course = await prisma.course.findUnique({ where: { id: topic.courseId } })
          return showTopics(ctx, s, jid, topic.courseId, a)
        }
        // Leaf topic: check purchase/lock before serving questions.
        // Users may use their free trial questions on locked topics; only
        // request payment once the trial limit is actually exhausted.
        if (topic.locked && !s.premium && !(await isTopicUnlocked(s, topic.id)) && await exhausted(s)) {
          const opts = []
          if (topic.dailyPrice > 0) opts.push({ id: `topic_access:${topic.id}:daily`, text: `1 Day · ${await money(topic.dailyPrice)}` })
          if (topic.weeklyPrice > 0) opts.push({ id: `topic_access:${topic.id}:weekly`, text: `1 Week · ${await money(topic.weeklyPrice)}` })
          if (topic.monthlyPrice > 0) opts.push({ id: `topic_access:${topic.id}:monthly`, text: `1 Month · ${await money(topic.monthlyPrice)}` })
          opts.push({ id: 'go_premium', text: '⭐ Go Premium' })
          await buttons(ctx, jid, `🔒 *${topic.name}* is locked.\n\nChoose an access plan below to unlock this topic.`, opts, 'Pay securely with MTN or Airtel Money')
          return
        }
        const { q, completed } = await pickQuestion(s, a)
        return serveQuestion(ctx, s, jid, q, { completed })
      }
      case 'ans': return handleAnswer(ctx, s, jid, a, Number(b))
      case 'retry': {
        const q = await prisma.question.findUnique({ where: { id: a } })
        if (!q) return showMenu(ctx, s, jid)
        const { q: nextQ, completed } = await pickQuestion(s, q.topicId)
        return serveQuestion(ctx, s, jid, nextQ, { completed })
      }
      case 'explain': return handleExplain(ctx, s, jid, a)
case 'next': {
        const cur = await prisma.question.findUnique({ where: { id: a } })
        if (!cur) return showMenu(ctx, s, jid)
        const { q, completed } = await pickQuestion(s, cur.topicId)
        return serveQuestion(ctx, s, jid, q, { completed })
      }
      case 'qimg': {
        const q = await prisma.question.findUnique({ where: { id: a } })
        if (!q) return showMenu(ctx, s, jid)
        const topic = await prisma.topic.findUnique({ where: { id: q.topicId }, select: { name: true } })
        const alreadyAttempted = await hasAttempted(s.id, q.id)
        return sendQuestionImage(ctx, jid, q, Number(b), topic.name, alreadyAttempted)
      }
      case 'get_answer': {
        const q = await prisma.question.findUnique({ where: { id: a } })
        if (!q) return showMenu(ctx, s, jid)
        const topic = await prisma.topic.findUnique({ where: { id: q.topicId }, select: { name: true } })
        console.log('[get_answer] q:', JSON.stringify(q).slice(0, 1500))
        console.log('[get_answer] topic:', topic?.name, 'b:', b)
        return sendAllModelAnswerImages(ctx, jid, q, topic.name)
      }
      case 'submit_answer': return handleSubmitAnswer(ctx, s, jid, a)
      case 'finish_answer': 
        console.log('[bot] finish_answer button clicked, qid:', a)
        // Directly proceed to grading when Done button is clicked
        const qForFinish = await prisma.question.findUnique({ where: { id: a } })
        if (!qForFinish) return showMenu(ctx, s, jid)
        // Refresh student to get latest state from DB
        const freshStudent = await fresh(s)
        const stateForFinish = getState(freshStudent)
        const studentAnswerImages = stateForFinish.studentAnswerImages || []
        const studentAnswerText = stateForFinish.studentAnswerText || ''
        console.log('[bot] finish_answer: images in state:', studentAnswerImages.length)
        if (studentAnswerImages.length === 0) {
          await text(ctx, jid, '❌ You must submit at least 1 image of your answer before finishing. Please send a photo of your work.')
          return
        }
        return gradeAndSendResult(ctx, freshStudent, jid, qForFinish, studentAnswerText, studentAnswerImages)
      case 'pay':
        await setState(s, { step: 'await_msisdn', pendingPlan: 'permanent' })
        return text(ctx, jid, '💳 Premium (unlimited): *' + await money(await premiumPrice()) + '*\n\nReply with the mobile money number to charge (e.g. 0771234567), or reply *same* to use this WhatsApp number.')
      case 'pay_premium': {
        await setState(s, { step: 'await_msisdn', pendingPlan: 'permanent' })
        return text(ctx, jid, '💳 Premium (unlimited): *' + await money(await premiumPrice()) + '*\n\nReply with the mobile money number to charge (e.g. 0771234567), or reply *same* to use this WhatsApp number.')
      }
      case 'pay_daily': {
        await setState(s, { step: 'await_msisdn', pendingPlan: 'daily' })
        return text(ctx, jid, '📅 Daily access: *' + await money(await getSetting('daily_price')) + '*\n\nReply with the mobile money number to charge (e.g. 0771234567), or reply *same* to use this WhatsApp number.')
      }
    }
  }

  if (/^(rank|ranking|my rank|stats|my stats|position)$/i.test(lower)) return handleRank(ctx, s, jid)

  if (state.step === 'await_msisdn') {
    const msisdn = normalizeMsisdn(lower === 'same' || lower === 'yes' ? phone : raw)
    if (!msisdn) return text(ctx, jid, "That doesn't look like a valid number. Send it like *0771234567*, or reply *same*.")
    return startPayment(ctx, s, jid, msisdn, state.pendingTopicId, state.pendingPlan)
  }

  // Handle student answer submission (image or text) for long questions
  if (state.step && state.step.startsWith('awaiting_answer_image') && state.questionId) {
    return handleStudentAnswer(ctx, s, jid, msg, state.questionId)
  }

  if (state.step === 'answering' && /^[abc]\.?$/.test(lower)) {
    return handleAnswer(ctx, s, jid, state.questionId, 'abc'.indexOf(lower[0]))
  }
  if (state.questionId && /^(next|next question)$/.test(lower)) {
    const cur = await prisma.question.findUnique({ where: { id: state.questionId } })
    if (cur) { const { q, completed } = await pickQuestion(s, cur.topicId); return serveQuestion(ctx, s, jid, q, { completed }) }
  }
  if (state.questionId && /^(retry|re-?attempt|try again)$/.test(lower)) return serveQuestion(ctx, s, jid, await prisma.question.findUnique({ where: { id: state.questionId } }))
  if (state.questionId && /^(explain|explanation)$/.test(lower)) return handleExplain(ctx, s, jid, state.questionId)
  if (state.step === 'paywall' && /^(pay|buy|upgrade)$/.test(lower)) {
    return sendPaywall(ctx, s, jid)
  }

  const attemptsCount = await prisma.attempt.count({ where: { studentId: s.id } })
  const isNew = !state.greeted && attemptsCount === 0
  const isGreeting = /^(hi+|hello+|hey+|hie|hola|start|menu|courses|good\s+(morning|afternoon|evening))\b/i.test(raw)
  if (isGreeting || isNew) {
    await showMenu(ctx, s, jid, { greet: true })
    return setState(await fresh(s), { greeted: true })
  }
  if (!state.step) return showMenu(ctx, s, jid)
  return text(ctx, jid, 'Say *hi* for the course menu, or *rank* to see your ranking.')
}


export async function notifyPaid(ctx, student, tx) {
  const jid = student.jid
  if (!jid) return
  if (tx?.topicId) {
    const topic = await prisma.topic.findUnique({ where: { id: tx.topicId }, select: { name: true } })
    const plan = tx.plan || 'monthly'
    const planLabel = plan === 'daily' ? '1 day' : plan === 'weekly' ? '1 week' : '1 month'
    await buttons(ctx, jid, `🎉 Payment received — *${topic?.name || 'this topic'}* is now unlocked for *${planLabel}* access.`, [{ id: 'menu', text: 'Choose a course' }])
    return
  }
  const plan = tx?.plan || 'permanent'
  const label = plan === 'daily' ? '1 day' : '30 days (unlimited)'
  await buttons(ctx, jid, `🎉 Payment received — you're now *Premium*! Unlimited questions for *${label}*.`, [{ id: 'menu', text: 'Choose a course' }])
}

export async function notifyPaymentFailed(ctx, student) {
  if (!student.jid) return
  await buttons(ctx, student.jid, "⚠️ Your mobile money payment wasn't completed (declined, cancelled or timed out). No money was taken. Tap below to try again.", [{ id: 'pay', text: 'Mobile Money Pay' }])
}
