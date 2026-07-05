// =========================================================================
// MODO SIMULACIÓN — módulo aislado y opcional.
// Para eliminar esta función por completo: borra este archivo y quita en
// server.js las 2 líneas marcadas con "=== INICIO/FIN MODO SIMULACIÓN ===".
// No modifica ningún modelo/colección existente salvo para leer/escribir
// matches, votes y configs (con backup previo) durante la simulación.
// =========================================================================
import express from 'express';
import crypto from 'crypto';

const BATCH_SIZE = 5000;
const FAKE_IP_PREFIX = 'SIM-';

function randomInt(min, max) {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

export function createSimulationRouter({ Match, Vote, Config, io, advanceRound, ROUND_ORDER, mongoose }) {
  const router = express.Router();

  const simulationStateSchema = new mongoose.Schema({
    key: { type: String, unique: true },
    active: { type: Boolean, default: false },
    backedUpAt: { type: Date, default: null }
  });
  const SimulationState = mongoose.models.SimulationState
    || mongoose.model('SimulationState', simulationStateSchema);

  // Handle del setInterval de la simulación de votos en tiempo real (en memoria,
  // se para sola si el servidor se reinicia; no necesita persistirse en BD).
  let liveInterval = null;

  async function getState() {
    let state = await SimulationState.findOne({ key: 'simulation_state' });
    if (!state) {
      state = await SimulationState.create({ key: 'simulation_state', active: false, backedUpAt: null });
    }
    return state;
  }

  async function copyCollection(sourceName, targetName) {
    const db = mongoose.connection.db;
    const targetCollections = await db.listCollections({ name: targetName }).toArray();
    if (targetCollections.length > 0) {
      await db.collection(targetName).drop();
    }
    const docs = await db.collection(sourceName).find({}).toArray();
    if (docs.length > 0) {
      await db.collection(targetName).insertMany(docs);
    } else {
      // Nos aseguramos de que la colección de backup exista aunque esté vacía
      await db.createCollection(targetName);
    }
  }

  async function restoreCollection(backupName, liveName) {
    const db = mongoose.connection.db;
    await db.collection(liveName).deleteMany({});
    const docs = await db.collection(backupName).find({}).toArray();
    if (docs.length > 0) {
      await db.collection(liveName).insertMany(docs);
    }
  }

  // -----------------------------------------------------------------
  // Estado del modo simulación
  // -----------------------------------------------------------------
  router.get('/status', async (req, res) => {
    try {
      const state = await getState();
      res.json({ active: state.active, backedUpAt: state.backedUpAt });
    } catch (error) {
      console.error(error);
      res.status(500).json({ error: 'Error al leer el estado de la simulación' });
    }
  });

  // -----------------------------------------------------------------
  // Activar modo simulación (crea el backup una sola vez por sesión)
  // -----------------------------------------------------------------
  router.post('/enable', async (req, res) => {
    try {
      const state = await getState();
      if (state.active) {
        return res.json({ active: true, backedUpAt: state.backedUpAt, message: 'El modo simulación ya estaba activo' });
      }

      await copyCollection('matches', 'matches_backup');
      await copyCollection('votes', 'votes_backup');
      await copyCollection('configs', 'config_backup');

      state.active = true;
      state.backedUpAt = new Date();
      await state.save();

      res.json({ active: true, backedUpAt: state.backedUpAt });
    } catch (error) {
      console.error(error);
      res.status(500).json({ error: 'Error activando el modo simulación' });
    }
  });

  // -----------------------------------------------------------------
  // Restaurar datos reales desde el backup y salir del modo simulación
  // -----------------------------------------------------------------
  router.post('/restore', async (req, res) => {
    try {
      const state = await getState();
      if (!state.active) {
        return res.status(400).json({ error: 'No hay ninguna simulación activa que restaurar' });
      }

      // Si había votos en tiempo real corriendo, los paramos antes de restaurar
      // para que no sigan escribiendo sobre los datos justo cuando se restauran.
      if (liveInterval) {
        clearInterval(liveInterval);
        liveInterval = null;
      }

      await restoreCollection('matches_backup', 'matches');
      await restoreCollection('votes_backup', 'votes');
      await restoreCollection('config_backup', 'configs');

      const db = mongoose.connection.db;
      for (const name of ['matches_backup', 'votes_backup', 'config_backup']) {
        const existing = await db.listCollections({ name }).toArray();
        if (existing.length > 0) await db.collection(name).drop();
      }

      state.active = false;
      state.backedUpAt = null;
      await state.save();

      const allMatches = await Match.find().sort({ id: 1 });
      const config = await Config.findOne({ key: 'global_settings' });
      io.emit('initialData', allMatches);
      if (config) io.emit('timerUpdate', config.timerEndDate);

      res.json({ active: false, message: 'Datos reales restaurados correctamente' });
    } catch (error) {
      console.error(error);
      res.status(500).json({ error: 'Error restaurando los datos reales' });
    }
  });

  // -----------------------------------------------------------------
  // Generar votos falsos para una ronda (crea documentos reales en Vote)
  // -----------------------------------------------------------------
  async function generateVotesForRound(round, min, max) {
    const matches = await Match.find({ round, status: 'active' });
    if (matches.length === 0) return { matchesAffected: 0, votesInserted: 0 };

    let votesInserted = 0;

    for (const match of matches) {
      // Regenerar: borrar los votos simulados previos de este partido
      await Vote.deleteMany({ matchId: match.id, userIp: { $regex: `^${FAKE_IP_PREFIX}` } });

      const votesA = randomInt(min, max);
      const votesB = randomInt(min, max);

      const fakeVotes = [];
      for (let i = 0; i < votesA; i++) {
        fakeVotes.push({
          matchId: match.id,
          userIp: `${FAKE_IP_PREFIX}${match.id}-A-${crypto.randomUUID()}`,
          teamVoted: 'teamA'
        });
      }
      for (let i = 0; i < votesB; i++) {
        fakeVotes.push({
          matchId: match.id,
          userIp: `${FAKE_IP_PREFIX}${match.id}-B-${crypto.randomUUID()}`,
          teamVoted: 'teamB'
        });
      }

      for (let i = 0; i < fakeVotes.length; i += BATCH_SIZE) {
        await Vote.insertMany(fakeVotes.slice(i, i + BATCH_SIZE));
      }
      votesInserted += fakeVotes.length;

      match.votesA = votesA;
      match.votesB = votesB;
      await match.save();
      io.emit('matchUpdate', match);
    }

    return { matchesAffected: matches.length, votesInserted };
  }

  // -----------------------------------------------------------------
  // Botón "Generar simulación" (también sirve para regenerar la ronda actual)
  // -----------------------------------------------------------------
  router.post('/generate', async (req, res) => {
    try {
      const state = await getState();
      if (!state.active) {
        return res.status(400).json({ error: 'Activa primero el modo simulación' });
      }

      let { round, min, max } = req.body;
      min = Number(min);
      max = Number(max);
      if (!Number.isFinite(min) || !Number.isFinite(max) || min < 0 || max < min) {
        return res.status(400).json({ error: 'Rango de votos inválido' });
      }

      if (!round) {
        const config = await Config.findOne({ key: 'global_settings' });
        round = config.currentRound;
      }

      const result = await generateVotesForRound(round, min, max);
      res.json({ round, ...result });
    } catch (error) {
      console.error(error);
      res.status(500).json({ error: 'Error generando la simulación de votos' });
    }
  });

  // -----------------------------------------------------------------
  // Botón "Simular hasta esta fase": genera votos + reutiliza advanceRound()
  // -----------------------------------------------------------------
  router.post('/advance-to', async (req, res) => {
    try {
      const state = await getState();
      if (!state.active) {
        return res.status(400).json({ error: 'Activa primero el modo simulación' });
      }

      let { targetRound, min, max } = req.body;
      min = Number(min);
      max = Number(max);
      if (!Number.isFinite(min) || !Number.isFinite(max) || min < 0 || max < min) {
        return res.status(400).json({ error: 'Rango de votos inválido' });
      }

      const targetIndex = ROUND_ORDER.indexOf(targetRound);
      if (targetIndex === -1) {
        return res.status(400).json({ error: 'Fase de destino no válida' });
      }

      let config = await Config.findOne({ key: 'global_settings' });
      let currentIndex = ROUND_ORDER.indexOf(config.currentRound);

      if (currentIndex > targetIndex) {
        return res.status(400).json({ error: 'No se puede simular hacia una fase anterior a la actual' });
      }

      while (currentIndex < targetIndex) {
        await generateVotesForRound(ROUND_ORDER[currentIndex], min, max);
        await advanceRound();
        config = await Config.findOne({ key: 'global_settings' });
        currentIndex = ROUND_ORDER.indexOf(config.currentRound);
      }

      // Rellenamos también de votos la ronda de destino para que no se vea a 0%
      await generateVotesForRound(ROUND_ORDER[currentIndex], min, max);

      res.json({ message: 'Simulación completada', currentRound: config.currentRound });
    } catch (error) {
      console.error(error);
      res.status(500).json({ error: 'Error simulando hasta la fase indicada' });
    }
  });

  // -----------------------------------------------------------------
  // Votos en tiempo real: simula votantes llegando poco a poco para
  // comprobar que las actualizaciones en vivo (sockets) no rompen nada.
  // Sube, baja (cuando un "votante" cambia de bando) o ambas cosas a la vez.
  // -----------------------------------------------------------------
  async function liveTick(matchesPerTick) {
    const config = await Config.findOne({ key: 'global_settings' });
    if (!config) return;

    const activeMatches = await Match.find({ round: config.currentRound, status: 'active' });
    if (activeMatches.length === 0) return;

    const shuffled = [...activeMatches].sort(() => Math.random() - 0.5);
    const picks = shuffled.slice(0, Math.min(matchesPerTick, activeMatches.length));

    for (const match of picks) {
      const shouldSwitchExistingVoter = Math.random() < 0.3;
      const existingFakeVote = shouldSwitchExistingVoter
        ? await Vote.findOne({ matchId: match.id, userIp: { $regex: `^${FAKE_IP_PREFIX}` } })
        : null;

      if (existingFakeVote) {
        // Un votante falso ya existente cambia de bando: baja uno, sube el otro
        const newTeam = existingFakeVote.teamVoted === 'teamA' ? 'teamB' : 'teamA';
        if (existingFakeVote.teamVoted === 'teamA') match.votesA = Math.max(0, match.votesA - 1);
        else match.votesB = Math.max(0, match.votesB - 1);
        if (newTeam === 'teamA') match.votesA += 1;
        else match.votesB += 1;
        existingFakeVote.teamVoted = newTeam;
        await existingFakeVote.save();
      } else {
        // Llega un votante falso nuevo: sube un equipo al azar
        const team = Math.random() < 0.5 ? 'teamA' : 'teamB';
        await Vote.create({
          matchId: match.id,
          userIp: `${FAKE_IP_PREFIX}${match.id}-live-${crypto.randomUUID()}`,
          teamVoted: team
        });
        if (team === 'teamA') match.votesA += 1;
        else match.votesB += 1;
      }

      await match.save();
      io.emit('matchUpdate', match);
    }
  }

  router.get('/live/status', (req, res) => {
    res.json({ running: !!liveInterval });
  });

  router.post('/live/start', async (req, res) => {
    try {
      const state = await getState();
      if (!state.active) {
        return res.status(400).json({ error: 'Activa primero el modo simulación' });
      }
      if (liveInterval) {
        return res.json({ running: true, message: 'Ya estaba en marcha' });
      }

      let { intervalMs, matchesPerTick } = req.body;
      intervalMs = Number(intervalMs);
      matchesPerTick = Number(matchesPerTick);
      if (!Number.isFinite(intervalMs) || intervalMs < 300) intervalMs = 1500;
      if (!Number.isFinite(matchesPerTick) || matchesPerTick < 1) matchesPerTick = 2;

      liveInterval = setInterval(() => {
        liveTick(matchesPerTick).catch(err => console.error('Error en tick de votos en vivo:', err));
      }, intervalMs);

      res.json({ running: true, intervalMs, matchesPerTick });
    } catch (error) {
      console.error(error);
      res.status(500).json({ error: 'Error iniciando la simulación en tiempo real' });
    }
  });

  router.post('/live/stop', (req, res) => {
    if (liveInterval) {
      clearInterval(liveInterval);
      liveInterval = null;
    }
    res.json({ running: false });
  });

  return router;
}
