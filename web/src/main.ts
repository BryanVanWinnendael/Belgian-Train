import './style.css';

const app = document.querySelector<HTMLDivElement>('#app');
if (app) {
  app.innerHTML = `
    <main class="placeholder">
      <h1>Live Belgian Trains</h1>
      <p>Scaffold ready. The map arrives in milestone 5.</p>
    </main>`;
}
