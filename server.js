const express = require('express');
const app = express();
const http = require('http').createServer(app);
const io = require('socket.io')(http);

app.use(express.static('public'));

// --- GAME CONSTANTS ---
const MAP_WIDTH = 6000;  // 1.5x Larger
const MAP_HEIGHT = 6000; // 1.5x Larger
const ZONE_WIDTH = 325; 
const MAX_BULLET_DIST = MAP_WIDTH / 2;
const MAX_DRONES = 8;
const DRONE_ORBIT_DIST = 150;
const DRONE_MAX_DIST = 800;
const BOTS_PER_TEAM = 6; 

let players = {};
let bullets = [];
let drones = []; 
let shapes = {}; 
let shapeIdCounter = 0;
let droneIdCounter = 0;
let botIdCounter = 0;

// --- STAT FORMULAS ---
function getMaxHealth(level) { return 8 * Math.pow(2.3, level); }
function getRegen(level) { return 1 * Math.pow(2, level); }
function getSpeed(level) { return 5 * (1 + (level * 0.10)); }
function getDamage(level) { return 1 * Math.pow(2, level); }
function getPenetration(level) { return 1 + (level * 2); }
function getReloadTime(level) { return Math.max(200, 1200 - (level * 200)); }

function getDroneHealth(penLevel) { return 2 * Math.pow(2, penLevel); }
function getDroneDamage(dmgLevel) { if (dmgLevel <= 1) return 0.5; return 0.5 * Math.pow(2, dmgLevel - 1); }

function lerpAngle(start, end, amount) {
    let diff = end - start;
    while (diff < -Math.PI) diff += Math.PI * 2;
    while (diff > Math.PI) diff -= Math.PI * 2;
    return start + (diff * amount);
}

// --- SHAPE SPAWNER ---
function spawnShape() {
    let id = shapeIdCounter++;
    let isYellow = Math.random() < 0.7;
    let maxHp = isYellow ? 2 : 4;
    let xpVal = isYellow ? 1 : 2; 
    
    shapes[id] = {
        id: id,
        x: Math.random() * (MAP_WIDTH - 200) + 100,
        y: Math.random() * (MAP_HEIGHT - 200) + 100,
        angle: Math.random() * Math.PI * 2, 
        size: isYellow ? 32 : 38,
        radius: isYellow ? 20 : 25,
        color: isYellow ? '#ffe869' : '#c369ff', 
        maxHealth: maxHp,
        health: maxHp,
        xpValue: xpVal
    };
}
// Increased spawn count for larger map
for(let i=0; i<225; i++) spawnShape();

function getSpawnPos(team) {
    if (team === 'green') {
        return { x: Math.random() * (ZONE_WIDTH - 100) + 50, y: Math.random() * (MAP_HEIGHT - 100) + 50 };
    } else {
        return { x: (MAP_WIDTH - ZONE_WIDTH) + Math.random() * (ZONE_WIDTH - 100) + 50, y: Math.random() * (MAP_HEIGHT - 100) + 50 };
    }
}

function addXp(player, amount) {
    // Slower progress for bots (30% XP gain)
    if (player.isBot) {
        amount = Math.ceil(amount * 0.3); 
    }
    
    player.xp += amount;
    while (player.xp >= player.nextLevelXp) {
        player.upgradePoints++;
        player.nextLevelXp = Math.ceil(player.nextLevelXp * 1.3);
    }
}

// --- BOT LOGIC ---
function createBot(team) {
    let id = 'bot_' + botIdCounter++;
    let pos = getSpawnPos(team);
    players[id] = {
        id: id, playerId: id, isBot: true,
        username: "Bot " + botIdCounter,
        team: team,
        color: team === 'green' ? '#00ff00' : '#ff0000',
        x: pos.x, y: pos.y, angle: Math.random() * Math.PI * 2,
        class: 'tank',
        maxHealth: 8, health: 8, isDead: false, lastShotTime: 0,
        xp: 0, nextLevelXp: 2, upgradePoints: 0,
        upgrades: { damage: 0, penetration: 0, speed: 0, health: 0, regen: 0, reload: 0 },
        mouseX: 0, mouseY: 0, isMouseDown: false
    };
}

for (let i = 0; i < BOTS_PER_TEAM; i++) {
    createBot('green');
    createBot('red');
}

function updateBotAI(bot) {
    if (bot.isDead) return;

    // 1. UPGRADE LOGIC
    if (bot.upgradePoints > 0) {
        let r = Math.random();
        let statToUpgrade = '';
        if (r < 0.35) statToUpgrade = 'damage';
        else if (r < 0.70) statToUpgrade = 'health';
        else if (r < 0.78) statToUpgrade = 'reload';
        else if (r < 0.86) statToUpgrade = 'speed';
        else if (r < 0.94) statToUpgrade = 'penetration';
        else statToUpgrade = 'regen';

        let totalUpgrades = 0;
        for(let k in bot.upgrades) totalUpgrades += bot.upgrades[k];

        if (totalUpgrades < 20 && bot.upgrades[statToUpgrade] < 5) {
            bot.upgradePoints--;
            bot.upgrades[statToUpgrade]++;
            if (statToUpgrade === 'health') {
                const oldMax = bot.maxHealth;
                bot.maxHealth = getMaxHealth(bot.upgrades.health);
                bot.health += (bot.maxHealth - oldMax);
            }
        }
    }

    // 2. EVOLUTION LOGIC
    let total = 0;
    for(let k in bot.upgrades) total += bot.upgrades[k];
    if (total >= 5 && bot.class === 'tank') bot.class = 'double_barrel';
    if (total >= 10 && bot.class === 'double_barrel') bot.class = Math.random() < 0.5 ? 'quad_barrel' : 'sniper';

    // 3. TARGETING
    let closestTarget = null;
    let closestDist = 10000;

    for (let pid in players) {
        let other = players[pid];
        if (other.team !== bot.team && !other.isDead) {
            let d = Math.sqrt((bot.x-other.x)**2 + (bot.y-other.y)**2);
            if (d < 800 && d < closestDist) { // Increased view range for larger map
                closestDist = d;
                closestTarget = other;
            }
        }
    }

    if (!closestTarget) {
        for (let sid in shapes) {
            let s = shapes[sid];
            let d = Math.sqrt((bot.x-s.x)**2 + (bot.y-s.y)**2);
            if (d < closestDist) {
                closestDist = d;
                closestTarget = s;
            }
        }
    }

    // 4. MOVEMENT & SEPARATION
    if (closestTarget) {
        let dx = closestTarget.x - bot.x;
        let dy = closestTarget.y - bot.y;
        let targetAngle = Math.atan2(dy, dx);
        bot.angle = lerpAngle(bot.angle, targetAngle, 0.2);
        bot.isMouseDown = true; 
        
        let stopDist = 200; 
        if (closestDist > stopDist) {
            bot.x += Math.cos(targetAngle) * getSpeed(bot.upgrades.speed);
            bot.y += Math.sin(targetAngle) * getSpeed(bot.upgrades.speed);
        }
    } else {
        bot.isMouseDown = false;
        bot.angle += (Math.random() - 0.5) * 0.1;
        bot.x += Math.cos(bot.angle) * 2;
        bot.y += Math.sin(bot.angle) * 2;
    }

    // --- NEW: BOT SEPARATION ---
    for (let pid in players) {
        let other = players[pid];
        if (other.id !== bot.id && !other.isDead && other.team === bot.team) {
            let ddx = bot.x - other.x;
            let ddy = bot.y - other.y;
            let distSq = ddx*ddx + ddy*ddy;
            // Push away if within 50px
            if (distSq < 2500 && distSq > 0.1) {
                let dist = Math.sqrt(distSq);
                let push = (50 - dist) * 0.05; // Gentle push
                bot.x += (ddx / dist) * push;
                bot.y += (ddy / dist) * push;
            }
        }
    }

    bot.x = Math.max(50, Math.min(MAP_WIDTH - 50, bot.x));
    bot.y = Math.max(50, Math.min(MAP_HEIGHT - 50, bot.y));
    
    if (bot.team === 'green' && bot.x > MAP_WIDTH - ZONE_WIDTH) bot.x = MAP_WIDTH - ZONE_WIDTH;
    if (bot.team === 'red' && bot.x < ZONE_WIDTH) bot.x = ZONE_WIDTH;

    if (bot.isMouseDown) handleShooting(bot);
}

function handleShooting(p) {
    if (p.class === 'overseer') return; 

    const cooldown = getReloadTime(p.upgrades.reload);
    const now = Date.now();
    if (now - p.lastShotTime < cooldown) return;

    p.lastShotTime = now;
    const dmg = getDamage(p.upgrades.damage);
    const pen = getPenetration(p.upgrades.penetration);

    const createBullet = (angleOffset, posOffset = 0) => {
        const angle = p.angle + angleOffset;
        const bx = p.x + Math.cos(p.angle + Math.PI/2) * posOffset;
        const by = p.y + Math.sin(p.angle + Math.PI/2) * posOffset;
        bullets.push({
            x: bx, y: by, startX: bx, startY: by,
            angle: angle, speed: 15, owner: p.id, team: p.team, color: p.color,
            damage: dmg, maxPenetration: pen, hitList: []
        });
    };

    if (p.class === 'double_barrel') {
        createBullet(0, -10); createBullet(0, 10);
    } else if (p.class === 'quad_barrel') {
        createBullet(0, 0); createBullet(Math.PI, 0);       
        createBullet(Math.PI/2, 0); createBullet(-Math.PI/2, 0);    
    } else if (p.class === 'sniper') {
        createBullet(0, 0);
    } else {
        createBullet(0, 0);
    }
}

io.on('connection', (socket) => {
    console.log('User connected:', socket.id);

    socket.on('joinGame', (data) => {
        const team = data.team === 'red' ? 'red' : 'green';
        const pos = getSpawnPos(team);

        players[socket.id] = {
            id: socket.id, playerId: socket.id, isBot: false,
            x: pos.x, y: pos.y, angle: 0, 
            color: team === 'green' ? '#00ff00' : '#ff0000', 
            team: team, username: data.username || "Guest",
            class: 'tank', 
            maxHealth: 8, health: 8, isDead: false, lastShotTime: 0,
            xp: 0, nextLevelXp: 2, upgradePoints: 0,
            upgrades: { damage: 0, penetration: 0, speed: 0, health: 0, regen: 0, reload: 0 },
            mouseX: 0, mouseY: 0, isMouseDown: false
        };
        socket.emit('mapDetails', { width: MAP_WIDTH, height: MAP_HEIGHT, zoneWidth: ZONE_WIDTH });
    });

    socket.on('playerInput', (input) => {
        let p = players[socket.id];
        if (!p || p.isDead) return;

        p.mouseX = input.mx || 0;
        p.mouseY = input.my || 0;
        p.isMouseDown = input.mouseDown || false;

        const speed = getSpeed(p.upgrades.speed);
        let dx = 0, dy = 0;
        if (input.left) dx -= 1;
        if (input.right) dx += 1;
        if (input.up) dy -= 1;
        if (input.down) dy += 1;

        if (dx !== 0 || dy !== 0) {
            const length = Math.sqrt(dx * dx + dy * dy);
            p.x += (dx / length) * speed;
            p.y += (dy / length) * speed;
        }
        
        p.x = Math.max(20, Math.min(MAP_WIDTH - 20, p.x));
        p.y = Math.max(20, Math.min(MAP_HEIGHT - 20, p.y));
        p.angle = input.angle;
    });

    socket.on('evolve', (newClass) => {
        let p = players[socket.id];
        if (!p) return;
        let total = 0;
        for(let k in p.upgrades) total += p.upgrades[k];
        if (total >= 5 && p.class === 'tank' && newClass === 'double_barrel') p.class = 'double_barrel';
        if (total >= 10 && p.class === 'double_barrel') {
            if (newClass === 'quad_barrel') p.class = 'quad_barrel';
            if (newClass === 'sniper') p.class = 'sniper';
            if (newClass === 'overseer') p.class = 'overseer';
        }
    });

    socket.on('upgradeStat', (statName) => {
        let p = players[socket.id];
        if (!p) return;
        let totalUpgrades = 0;
        for (let key in p.upgrades) totalUpgrades += p.upgrades[key];
        if (totalUpgrades >= 20) return;

        if (p.upgradePoints > 0 && p.upgrades[statName] !== undefined && p.upgrades[statName] < 5) {
            p.upgradePoints--;
            p.upgrades[statName]++;
            if (statName === 'health') {
                const oldMax = p.maxHealth;
                p.maxHealth = getMaxHealth(p.upgrades.health);
                p.health += (p.maxHealth - oldMax);
            }
        }
    });

    socket.on('shoot', () => {
        let p = players[socket.id];
        if (!p || p.isDead) return;
        if (p.class === 'overseer') return;
        handleShooting(p);
    });

    socket.on('disconnect', () => {
        delete players[socket.id];
        drones = drones.filter(d => d.owner !== socket.id);
    });
});

setInterval(() => {
    for (let id in players) {
        let p = players[id];
        if (!p.isDead && p.health < p.maxHealth) {
            p.health = Math.min(p.maxHealth, p.health + getRegen(p.upgrades.regen));
        }
    }
}, 1000);

// --- MAIN GAME LOOP ---
setInterval(() => {
    const now = Date.now();
    
    // UPDATE BOTS
    for (let pid in players) {
        if (players[pid].isBot) updateBotAI(players[pid]);
    }

    // DRONE LOGIC
    for (let pid in players) {
        let p = players[pid];
        if (p.class === 'overseer' && !p.isDead) {
            const myDrones = drones.filter(d => d.owner === pid);
            const cooldown = getReloadTime(p.upgrades.reload);
            if (myDrones.length < MAX_DRONES && now - p.lastShotTime > cooldown) {
                p.lastShotTime = now;
                let did = droneIdCounter++;
                drones.push({
                    id: did, owner: pid, team: p.team, color: p.color,
                    x: p.x, y: p.y, angle: Math.random() * Math.PI * 2,
                    health: getDroneHealth(p.upgrades.penetration),
                    maxHealth: getDroneHealth(p.upgrades.penetration),
                    damage: getDroneDamage(p.upgrades.damage),
                    speed: 6, hitTimers: {} 
                });
            }
        }
    }

    for (let i = drones.length - 1; i >= 0; i--) {
        let d = drones[i];
        let p = players[d.owner];
        
        if (!p || p.isDead || d.health <= 0) {
            drones.splice(i, 1);
            continue;
        }

        let targetX = p.x;
        let targetY = p.y;

        if (p.isMouseDown) {
            targetX = p.mouseX;
            targetY = p.mouseY;
        } else {
            let closestDist = DRONE_MAX_DIST; 
            let closestTarget = null;

            for(let sid in shapes) {
                let s = shapes[sid];
                let distToPlayer = Math.sqrt((p.x-s.x)**2 + (p.y-s.y)**2);
                if(distToPlayer < DRONE_MAX_DIST) {
                     let distToDrone = Math.sqrt((d.x-s.x)**2 + (d.y-s.y)**2);
                     if(distToDrone < closestDist) { closestDist = distToDrone; closestTarget = s; }
                }
            }

            for(let pid in players) {
                let enemy = players[pid];
                if(enemy.team !== d.team && !enemy.isDead) {
                    let distToPlayer = Math.sqrt((p.x-enemy.x)**2 + (p.y-enemy.y)**2);
                    if(distToPlayer < DRONE_MAX_DIST) {
                        let distToDrone = Math.sqrt((d.x-enemy.x)**2 + (d.y-enemy.y)**2);
                        if(distToDrone < closestDist) { closestDist = distToDrone; closestTarget = enemy; }
                    }
                }
            }
            if (closestTarget) {
                targetX = closestTarget.x;
                targetY = closestTarget.y;
            } else {
                let orbitAngle = (now / 1000) + (d.id * 1);
                targetX = p.x + Math.cos(orbitAngle) * DRONE_ORBIT_DIST;
                targetY = p.y + Math.sin(orbitAngle) * DRONE_ORBIT_DIST;
            }
        }

        let dx = targetX - d.x;
        let dy = targetY - d.y;
        let targetAngle = Math.atan2(dy, dx);
        d.angle = lerpAngle(d.angle, targetAngle, 0.1);
        d.x += Math.cos(d.angle) * d.speed;
        d.y += Math.sin(d.angle) * d.speed;

        // Drone Separation
        for (let j = 0; j < drones.length; j++) {
            let other = drones[j];
            if (i === j) continue;
            let ddx = d.x - other.x;
            let ddy = d.y - other.y;
            let distSq = ddx*ddx + ddy*ddy;
            if (distSq < 625 && distSq > 0.001) {
                let dist = Math.sqrt(distSq);
                let push = (25 - dist) * 0.1; 
                d.x += (ddx / dist) * push;
                d.y += (ddy / dist) * push;
            }
        }

        if (!p.isMouseDown) {
            let distToPlayer = Math.sqrt((d.x - p.x)**2 + (d.y - p.y)**2);
            if (distToPlayer > DRONE_MAX_DIST) {
                let angleToPlayer = Math.atan2(d.y - p.y, d.x - p.x);
                d.x = p.x + Math.cos(angleToPlayer) * DRONE_MAX_DIST;
                d.y = p.y + Math.sin(angleToPlayer) * DRONE_MAX_DIST;
            }
        }

        d.x = Math.max(20, Math.min(MAP_WIDTH - 20, d.x));
        d.y = Math.max(20, Math.min(MAP_HEIGHT - 20, d.y));
        if (d.team === 'green' && d.x > MAP_WIDTH - ZONE_WIDTH) d.x = MAP_WIDTH - ZONE_WIDTH;
        if (d.team === 'red' && d.x < ZONE_WIDTH) d.x = ZONE_WIDTH;

        const checkDamage = (target, tid, isShape) => {
            let hitDist = isShape ? target.radius + 10 : 30;
            if (Math.sqrt((d.x-target.x)**2 + (d.y-target.y)**2) < hitDist) {
                if (!d.hitTimers[tid] || now - d.hitTimers[tid] > 500) {
                    d.hitTimers[tid] = now;
                    target.health -= d.damage;
                    let crashDamage = isShape ? ((target.xpValue === 1) ? 2 : 4) : 8;
                    d.health -= crashDamage;

                    if (target.health <= 0) {
                        if (isShape) {
                            addXp(p, target.xpValue);
                            delete shapes[tid]; spawnShape();
                        } else {
                            addXp(p, Math.floor(target.xp * 0.35));
                            let retainedXp = Math.floor(target.xp * 0.25);
                            target.xp = 0; target.nextLevelXp = 2; target.upgradePoints = 0;
                            target.upgrades = { damage: 0, penetration: 0, speed: 0, health: 0, regen: 0, reload: 0 };
                            target.maxHealth = 8; target.class = 'tank';
                            addXp(target, retainedXp);
                            target.isDead = true; target.health = 0;
                            setTimeout(() => {
                                if (players[tid]) {
                                    const newPos = getSpawnPos(target.team);
                                    players[tid].x = newPos.x; players[tid].y = newPos.y;
                                    players[tid].health = players[tid].maxHealth; players[tid].isDead = false;
                                }
                            }, 3000);
                        }
                    }
                }
            }
        };

        for(let sid in shapes) checkDamage(shapes[sid], sid, true);
        for(let pid in players) {
            if(players[pid].team !== d.team && !players[pid].isDead) checkDamage(players[pid], pid, false);
        }
    }

    // BULLETS
    for (let i = bullets.length - 1; i >= 0; i--) {
        let b = bullets[i];
        b.x += Math.cos(b.angle) * b.speed;
        b.y += Math.sin(b.angle) * b.speed;
        
        const dist = Math.sqrt(Math.pow(b.x - b.startX, 2) + Math.pow(b.y - b.startY, 2));
        if (dist > MAX_BULLET_DIST || (b.team === 'green' && b.x > MAP_WIDTH - ZONE_WIDTH) || (b.team === 'red' && b.x < ZONE_WIDTH)) {
            bullets.splice(i, 1); continue;
        }

        for (let j = drones.length - 1; j >= 0; j--) {
            let d = drones[j];
            if (b.team !== d.team && !b.hitList.includes('d'+d.id)) {
                if (Math.sqrt((b.x-d.x)**2 + (b.y-d.y)**2) < 20) {
                    d.health -= b.damage; 
                    b.hitList.push('d'+d.id);
                    b.maxPenetration--;
                    if (d.health <= 0) drones.splice(j, 1);
                    if (b.maxPenetration <= 0) break;
                }
            }
        }
        if (b.maxPenetration <= 0) { bullets.splice(i, 1); continue; }

        for (let id in shapes) {
            if (b.hitList.includes(id)) continue;
            let s = shapes[id];
            if (Math.sqrt((b.x-s.x)**2 + (b.y-s.y)**2) < s.radius + 10) {
                s.health -= b.damage; b.hitList.push(id); b.maxPenetration--;
                if (s.health <= 0) {
                    if (players[b.owner]) addXp(players[b.owner], s.xpValue);
                    delete shapes[id]; spawnShape();
                }
                if (b.maxPenetration <= 0) break;
            }
        }
        if (b.maxPenetration > 0) {
            for (let pid in players) {
                let p = players[pid];
                if (p.isDead || b.team === p.team || b.hitList.includes(pid)) continue;
                if (Math.sqrt((b.x-p.x)**2 + (b.y-p.y)**2) < 30) {
                    p.health -= b.damage; b.hitList.push(pid); b.maxPenetration--;
                    if (p.health <= 0) {
                        let killer = players[b.owner];
                        if (killer) addXp(killer, Math.floor(p.xp * 0.35));
                        let retainedXp = Math.floor(p.xp * 0.25);
                        p.xp = 0; p.nextLevelXp = 2; p.upgradePoints = 0;
                        p.upgrades = { damage: 0, penetration: 0, speed: 0, health: 0, regen: 0, reload: 0 };
                        p.maxHealth = 8; p.class = 'tank';
                        addXp(p, retainedXp);
                        p.isDead = true; p.health = 0;
                        setTimeout(() => {
                            if (players[pid]) {
                                const newPos = getSpawnPos(p.team);
                                players[pid].x = newPos.x; players[pid].y = newPos.y;
                                players[pid].health = players[pid].maxHealth; players[pid].isDead = false;
                            }
                        }, 3000);
                    }
                    if (b.maxPenetration <= 0) break;
                }
            }
        }
        if (b.maxPenetration <= 0) bullets.splice(i, 1);
    }
    io.emit('stateUpdate', { players, bullets, shapes, drones });
}, 1000 / 60);

http.listen(3000, () => console.log('Server on 3000'));