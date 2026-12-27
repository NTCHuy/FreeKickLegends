import './style.css';
import { FreeKickController } from './sim/gameController';

const viewport = document.getElementById('viewport');
const hud = document.getElementById('hud');

if (viewport && hud) {
  new FreeKickController(viewport, hud);
}
