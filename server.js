import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = Number(process.env.PORT) || 3000;

// Prevent serving internal automation code or server/config files directly
app.use('/automation', (_req, res) => {
  res.status(404).send('Not found');
});

app.use('/src', (_req, res) => {
  res.status(404).send('Not found');
});

app.use(['/server.js', '/package.json', '/package-lock.json', '/metadata.json'], (_req, res) => {
  res.status(404).send('Not found');
});

app.use(
  express.static(__dirname, {
    extensions: ['html'],
    dotfiles: 'ignore',
  })
);

app.get('/', (_req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Apartment Paws server running on http://0.0.0.0:${PORT}`);
});
