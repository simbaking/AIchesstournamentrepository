# Chess Tournament Web App

This is a Node.js/Express web application for managing chess tournaments and playing games.

## Setup

1.  Ensure you have Node.js installed.
2.  Install dependencies:
    ```bash
    npm install
    ```

## Running the Server

Start the server using:

```bash
npm start
```

The server will run on `http://localhost:3000`.

## Features

*   **Built-In Onboarding**:
    *   Collapsible **Getting Started** 4-step live checklist right on the dashboard.
    *   **How to Play 📖** modal explaining Time Attack rules, scoring multipliers, variants, and controls.
    *   **Guided Tutorial 🎯** interactive 5-step spotlight walkthrough that follows along and auto-advances as you complete each action.
*   **Player Registration & Shared Accounts**:
    *   Register as a guest (1 human player per browser/device) or log in via **Account 👤** (shared Elo and stats across TAT & TAT 2).
    *   Add AI opponents in one click with **Default Register** (`cpu -1` to `cpu 2`), or add custom bots from Level `-1` (Random, 200 Elo) to Level `20` (Stockfish, 3080 Elo).
*   **Tournament Management**:
    *   Configure tournament duration (hours & minutes) and allowed chess variants before starting or update settings mid-tournament.
    *   Use **Clear Scores** to stop the clock and reset scores while keeping players registered, or **Reset Tournament** to clear everything.
*   **Matchmaking & Chess Game**:
    *   Accept challenges from **Open Offers** (humans get a **10-second priority window** before AI bots accept) or post custom matches in **Create Game Offer**.
    *   Supported variants: Standard, Freestyle (Chess 960), Kung Fu Chess (real-time cooldowns), Crazyhouse (drops), King of the Hill, and Atomic Chess.
    *   Draw offers, resignation, real-time clocks, and automatic board navigation when a game starts.
*   **Standings & Leaderboard**: Track live tournament scores (3× game duration per win, 1× per draw, plus multipliers) and view the permanent **All-Time Leaderboard 🏆**.

## How to Play

1.  Open `http://localhost:3000` in your browser.
2.  Click **Guided Tutorial 🎯** for an interactive walkthrough, or follow the **Getting Started** checklist:
    *   **Register Yourself**: Enter a guest name and click **Register** (or log in via **Account 👤** first to track permanent Elo).
    *   **Add Opponents (2+ Players)**: Click **Default Register** for 6 starter AI bots (`cpu -1` to `cpu 2`), add custom **Computer Player** bots, or have friends join from their devices.
    *   **Start Tournament**: Set **Hours** and **Minutes**, choose allowed variants, and click **Start Tournament**.
    *   **Play Games & Score**: Accept a match in **Open Offers** or post one in **Create Game Offer** — your chess board opens automatically!
3.  Play as many games as you can before the timer hits `00:00`. Click **Clear Scores** for a rematch with the same players or **Reset Tournament** to start fresh.
