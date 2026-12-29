/**
 * React entry point for the Personal Finance MCP App.
 */
import React from 'react';
import { createRoot } from 'react-dom/client';
import { AppView } from './App.js';
import './styles.css';
import { watchStackTables } from './stackTables.js';

const rootEl = document.getElementById('root');
if (rootEl) {
  watchStackTables(rootEl);
  createRoot(rootEl).render(
    <React.StrictMode>
      <AppView />
    </React.StrictMode>,
  );
}
