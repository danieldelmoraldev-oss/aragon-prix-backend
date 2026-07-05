import express from 'express';
import http from 'http';
import { Server } from 'socket.io';
import mongoose from 'mongoose';
import dotenv from 'dotenv';
// NUEVAS IMPORTACIONES PARA LAS IMÁGENES:
import multer from 'multer';
import { v2 as cloudinary } from 'cloudinary';
import { CloudinaryStorage } from 'multer-storage-cloudinary';
import cors from 'cors';
import path from 'path';
import crypto from 'crypto';
// === INICIO MODO SIMULACIÓN (borrar esta línea + backend/simulation.js para quitar la función) ===
import { createSimulationRouter } from './simulation.js';
// === FIN MODO SIMULACIÓN ===

// Cargar las variables del archivo .env
dotenv.config();
cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET,
});

const app = express();
const server = http.createServer(app);

// Habilitar CORS para peticiones HTTP normales (para el futuro panel de admin)
app.use(cors());
// Permitir que el servidor entienda datos JSON en las peticiones
app.use(express.json()); 

// =========================================
// CONFIGURACIÓN DE MULTER (Subida de imágenes)
// =========================================
const storage = new CloudinaryStorage({
  cloudinary,
  params: {
    folder: 'aragon-prix',
    allowed_formats: ['jpg', 'jpeg', 'png', 'webp'],
  },
});

const upload = multer({ storage });

// RUTA PARA RECIBIR LA IMAGEN DESDE EL PANEL DE ADMINISTRADOR
app.post('/api/upload', upload.single('image'), (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: 'No se ha subido ninguna imagen' });
  }
  
  // Le devolvemos al frontend la ruta donde se ha guardado la foto
  // Ejemplo: /uploads/1691234567-mifiesta.jpg
  res.json({
    imageUrl: req.file.path
});
});

const io = new Server(server, {
  cors: { origin: "*", methods: ["GET", "POST"] }
});

// =========================================
// 1. CONEXIÓN A MONGODB ATLAS
// =========================================
mongoose.connect(process.env.MONGO_URI)
  .then(() => console.log('🟢 Conectado a MongoDB Atlas'))
  .catch(err => console.error('🔴 Error conectando a Mongo:', err));

// =========================================
// 2. MODELOS DE LA BASE DE DATOS
// =========================================

// Modelo para los Partidos (Ahora con imágenes, fases y estado)
const matchSchema = new mongoose.Schema({
  id: Number,
  round: String, // 'dieciseisavos', 'octavos', 'cuartos', 'semis', 'final'
  status: { type: String, default: 'active' }, // 'active' (se puede votar), 'frozen' (tiempo acabado), 'completed' (pasó de ronda)
  
  teamA: String,
  teamA_image: { type: String, default: '' }, // Guardaremos la URL de la foto
  votesA: { type: Number, default: 0 },
  
  teamB: String,
  teamB_image: { type: String, default: '' },
  votesB: { type: Number, default: 0 }
});
const Match = mongoose.model('Match', matchSchema);

// Modelo para registrar quién vota (Anti-trampas por IP)
const voteSchema = new mongoose.Schema({
  matchId: Number,
  userIp: String,
  teamVoted: String
});
const Vote = mongoose.model('Vote', voteSchema);

// NUEVO: Modelo para la Configuración Global (El temporizador y la ronda actual)
const configSchema = new mongoose.Schema({
  key: { type: String, unique: true }, // Usaremos 'global_settings'
  currentRound: String, // Para decirle al frontend qué fase mostrar
  timerEndDate: Date    // La fecha en la que se acaba la cuenta atrás
});
const Config = mongoose.model('Config', configSchema);

// =========================================
// 3. INICIALIZAR DATOS (Si la BD está vacía)
// =========================================

// Extraídas a funciones reutilizables también por /api/admin/reset-tournament
async function createInitialMatches() {
  console.log('⚙️ Creando los 16 partidos de dieciseisavos (32 pueblos) en la BD...');
  const initialMatches = [];
  let idCounter = 1;
  for (let i = 1; i <= 32; i += 2) {
    initialMatches.push({
      id: idCounter++,
      round: 'dieciseisavos',
      status: 'active',
      teamA: `Pueblo ${i}`,
      teamB: `Pueblo ${i + 1}`,
      votesA: 0,
      votesB: 0
    });
  }
  await Match.insertMany(initialMatches);
  console.log('✅ Partidos iniciales creados.');
}

async function createInitialConfig() {
  console.log('⚙️ Creando configuración global...');
  await Config.create({
    key: 'global_settings',
    currentRound: 'dieciseisavos',
    // Por defecto, ponemos que el temporizador acabe en 7 días
    timerEndDate: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000)
  });
  console.log('✅ Configuración creada.');
}

async function initDB() {
  // Inicializar Partidos
  const countMatches = await Match.countDocuments();
  if (countMatches === 0) {
    await createInitialMatches();
  }

  // Inicializar Configuración Global
  const countConfig = await Config.countDocuments();
  if (countConfig === 0) {
    await createInitialConfig();
  }
}
initDB();
// =========================================
// RUTAS API PARA EL PANEL DE ADMINISTRADOR
// =========================================

// Leer todos los partidos
app.get('/api/matches', async (req, res) => {
  try {
    const matches = await Match.find().sort({ id: 1 });
    res.json(matches);
  } catch (error) {
    res.status(500).json({ error: 'Error cargando partidos' });
  }
});

// Guardar cambios en un partido (Nombres y Fotos)
app.put('/api/matches/:id', async (req, res) => {
  try {
    const matchId = req.params.id;
    const { teamA, teamB, teamA_image, teamB_image } = req.body;
    
    // Actualizamos la base de datos
    const updatedMatch = await Match.findOneAndUpdate(
      { id: matchId },
      { teamA, teamB, teamA_image, teamB_image },
      { new: true } // Esto hace que nos devuelva el documento ya actualizado
    );
    
    // ¡Avisamos a la web pública de que hay cambios para que se actualice sola!
    io.emit('matchUpdate', updatedMatch);
    
    res.json(updatedMatch);
  } catch (error) {
    res.status(500).json({ error: 'Error guardando el partido' });
  }
});

// Guarda una copia permanente del torneo actual (matches/votes/config) en
// colecciones "_archive" antes de resetear, por si se quiere sacar
// estadísticas más adelante. No se sobrescribe nunca: cada reset añade sus
// propios documentos etiquetados con resetId/archivedAt, se acumulan todos.
async function archiveTournamentBeforeReset() {
  const db = mongoose.connection.db;
  const resetId = crypto.randomUUID();
  const archivedAt = new Date();

  const [matchesDocs, votesDocs, configDocs] = await Promise.all([
    db.collection('matches').find({}).toArray(),
    db.collection('votes').find({}).toArray(),
    db.collection('configs').find({}).toArray()
  ]);

  const tagAndStrip = (docs) => docs.map(({ _id, ...rest }) => ({ ...rest, resetId, archivedAt }));

  if (matchesDocs.length > 0) await db.collection('matches_archive').insertMany(tagAndStrip(matchesDocs));
  if (votesDocs.length > 0) await db.collection('votes_archive').insertMany(tagAndStrip(votesDocs));
  if (configDocs.length > 0) await db.collection('config_archive').insertMany(tagAndStrip(configDocs));

  return { resetId, archivedAt, matchesArchived: matchesDocs.length, votesArchived: votesDocs.length };
}

// Resetear el torneo por completo: borra partidos/votos/config reales y
// vuelve a crear únicamente los 16 partidos iniciales de dieciseisavos.
// Acción permanente e independiente del Modo Simulación.
app.post('/api/admin/reset-tournament', async (req, res) => {
  try {
    const archive = await archiveTournamentBeforeReset();

    await Match.deleteMany({});
    await Vote.deleteMany({});
    await Config.deleteMany({});
    await createInitialMatches();
    await createInitialConfig();

    // Por seguridad, si quedaba una simulación a medias colgando, la limpiamos
    // también (sin depender de simulation.js: si no existen, no pasa nada).
    const db = mongoose.connection.db;
    for (const name of ['matches_backup', 'votes_backup', 'config_backup']) {
      const existing = await db.listCollections({ name }).toArray();
      if (existing.length > 0) await db.collection(name).drop();
    }
    await db.collection('simulationstates').updateOne(
      { key: 'simulation_state' },
      { $set: { active: false, backedUpAt: null } },
      { upsert: true }
    );

    const allMatches = await Match.find().sort({ id: 1 });
    const config = await Config.findOne({ key: 'global_settings' });
    io.emit('initialData', allMatches);
    io.emit('timerUpdate', config.timerEndDate);

    res.json({
      message: 'Torneo reseteado correctamente',
      archivedAt: archive.archivedAt,
      matchesArchived: archive.matchesArchived,
      votesArchived: archive.votesArchived
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Error reseteando el torneo' });
  }
});
// =========================================
// RUTAS PARA CONFIGURACIÓN Y FASES
// =========================================

// Obtener la configuración global (para ver el tiempo y la ronda actual)
app.get('/api/config', async (req, res) => {
  try {
    const config = await Config.findOne({ key: 'global_settings' });
    res.json(config);
  } catch (error) {
    res.status(500).json({ error: 'Error al cargar configuración' });
  }
});

// Actualizar el temporizador (o ponerlo a 0)
app.put('/api/config/timer', async (req, res) => {
  try {
    const { timerEndDate } = req.body;
    const config = await Config.findOneAndUpdate(
      { key: 'global_settings' },
      { timerEndDate },
      { new: true }
    );
    // Avisamos a todos los usuarios conectados del nuevo tiempo
    io.emit('timerUpdate', config.timerEndDate);
    res.json(config);
  } catch (error) {
    res.status(500).json({ error: 'Error actualizando el temporizador' });
  }
});

// Orden de las fases del torneo (también reutilizado por el modo simulación)
const ROUND_ORDER = ['dieciseisavos', 'octavos', 'cuartos', 'semifinales', 'final'];

// Lógica de avance de fase, extraída a función para poder reutilizarla
// tanto desde el endpoint HTTP de abajo como desde backend/simulation.js
async function advanceRound() {
  const config = await Config.findOne({ key: 'global_settings' });
  const currentRound = config.currentRound;

  // Obtenemos los partidos activos de la ronda actual
  const currentMatches = await Match.find({ round: currentRound, status: 'active' }).sort({ id: 1 });

  if (currentMatches.length === 0) {
    const err = new Error('No hay partidos activos para avanzar');
    err.status = 400;
    throw err;
  }

  const currentRoundIndex = ROUND_ORDER.indexOf(currentRound);

  if (currentRoundIndex >= ROUND_ORDER.length - 1) {
    const err = new Error('Ya estamos en la final');
    err.status = 400;
    throw err;
  }
  const nextRound = ROUND_ORDER[currentRoundIndex + 1];

  // 1. Congelar los partidos actuales
  await Match.updateMany({ round: currentRound }, { status: 'finished' });

  // 2. Calcular ganadores y generar los nuevos cruces
  const newMatches = [];
  // Calculamos el ID para los nuevos partidos (el último ID + 1)
  let nextId = currentMatches[currentMatches.length - 1].id + 1;

  for (let i = 0; i < currentMatches.length; i += 2) {
    const match1 = currentMatches[i];
    const match2 = currentMatches[i + 1];

    // Si por lo que sea hay impares (no debería), paramos
    if (!match2) break;

    // Determinar ganadores (si hay empate, pasa el A por defecto, o puedes meter lógica de desempate)
    const winner1 = match1.votesA >= match1.votesB
      ? { team: match1.teamA, img: match1.teamA_image }
      : { team: match1.teamB, img: match1.teamB_image };

    const winner2 = match2.votesA >= match2.votesB
      ? { team: match2.teamA, img: match2.teamA_image }
      : { team: match2.teamB, img: match2.teamB_image };

    newMatches.push({
      id: nextId++,
      round: nextRound,
      status: 'active',
      teamA: winner1.team,
      teamA_image: winner1.img,
      teamB: winner2.team,
      teamB_image: winner2.img,
      votesA: 0,
      votesB: 0
    });
  }

  // Insertamos los nuevos partidos en la BD
  await Match.insertMany(newMatches);

  // Actualizamos la ronda global
  config.currentRound = nextRound;
  // Opcional: Reiniciar el temporizador automáticamente para la nueva fase (+7 días)
  config.timerEndDate = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
  await config.save();

  // Le decimos a todo el mundo que recargue los datos
  const allMatches = await Match.find().sort({ id: 1 });
  io.emit('initialData', allMatches);
  io.emit('timerUpdate', config.timerEndDate);

  return { nextRound };
}

// AVANZAR DE FASE MÁGICAMENTE
app.post('/api/config/advance', async (req, res) => {
  try {
    const { nextRound } = await advanceRound();
    res.json({ message: 'Fase avanzada correctamente', nextRound });
  } catch (error) {
    console.error(error);
    res.status(error.status || 500).json({ error: error.message || 'Error al avanzar de fase' });
  }
});

// === INICIO MODO SIMULACIÓN (borrar este bloque + backend/simulation.js para quitar la función) ===
app.use('/api/simulation', createSimulationRouter({ Match, Vote, Config, io, advanceRound, ROUND_ORDER, mongoose }));
// === FIN MODO SIMULACIÓN ===

// =========================================
// 4. LÓGICA DE SOCKETS Y VOTOS
// =========================================
io.on('connection', async (socket) => {
  const userIp = socket.handshake.address;
  console.log(`🟢 Nuevo usuario: ${socket.id} (IP: ${userIp})`);

  // 1. Enviamos los partidos actuales desde la BD
  const matches = await Match.find().sort({ id: 1 });
  socket.emit('initialData', matches);

  // 2. NUEVO: Buscamos qué ha votado ya esta IP y se lo mandamos al frontend
  const userPreviousVotes = await Vote.find({ userIp });
  const votesMap = {};
  userPreviousVotes.forEach(vote => {
    votesMap[vote.matchId] = vote.teamVoted;
  });
  socket.emit('yourVotes', votesMap);

  // 3. Lógica de cuando el usuario hace clic en votar
  socket.on('vote', async ({ matchId, team }) => {
    try {
      // PROTECCIÓN DE TIEMPO: Comprobamos si el temporizador ha expirado
      const config = await Config.findOne({ key: 'global_settings' });
      const now = new Date();
      const timerEnd = new Date(config.timerEndDate);
      
      // Si la fecha actual es mayor a la del límite, ignoramos el voto automáticamente
      if (now > timerEnd) return;
      const existingVote = await Vote.findOne({ matchId, userIp });
      const match = await Match.findOne({ id: matchId });

      if (!match) return;

      if (existingVote) {
        if (existingVote.teamVoted !== team) {
          if (existingVote.teamVoted === 'teamA') match.votesA = Math.max(0, match.votesA - 1);
          if (existingVote.teamVoted === 'teamB') match.votesB = Math.max(0, match.votesB - 1);
          
          if (team === 'teamA') match.votesA += 1;
          if (team === 'teamB') match.votesB += 1;
          
          existingVote.teamVoted = team;
          await existingVote.save();
        }
      } else {
        if (team === 'teamA') match.votesA += 1;
        if (team === 'teamB') match.votesB += 1;
        await Vote.create({ matchId, userIp, teamVoted: team });
      }

      await match.save();
      io.emit('matchUpdate', match);

    } catch (error) {
      console.error('Error procesando el voto:', error);
    }
  });

  socket.on('disconnect', () => {
    console.log(`🔴 Usuario desconectado: ${socket.id}`);
  });
});

// INICIAR SERVIDOR
const PORT = 3000;
server.listen(PORT, '0.0.0.0', () => {
  console.log(`🚀 Backend funcionando en el puerto ${PORT}`);
});