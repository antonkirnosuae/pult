const $=s=>document.querySelector(s),root=document.documentElement;
/* тексты: язык берётся из <html lang> */
const plRu=(n,a,b,c)=>{const d=n%10,h=n%100;return n+' '+(d==1&&h!=11?a:d>1&&d<5&&(h<12||h>14)?b:c)},dRu=n=>plRu(n,'день','дня','дней'),dEn=n=>n+(n==1?' day':' days');
const RU={loc:'ru',names:['vps-1','Claude Pro','shop-bot.ru','OpenRouter','my-app.dev'],prices:['690 ₽','20 $','299 ₽','осталось 14 $','12 $'],kinds:['сервер','подписка','домен','баланс','домен'],
 paid:'Оплачено',topped:'Пополнено',late:n=>'просрочено '+dRu(n),lasts:n=>'хватит на '+dRu(n),empty:'кончился',today:'сегодня',Today:'Сегодня',tomorrow:'завтра',inDays:n=>'через '+dRu(n),
 meters:['Процессор','Память','Диск'],pct:v=>v+' %',silent:n=>'молчит '+plRu(n,'минуту','минуты','минут'),open:'Открыть Пульт',
 down:['Сервер не отвечает','vps-1 не отвечает 5 минут. Встали: Магазин, Лендинг'],up:['Сервер снова на связи','vps-1 снова отвечает'],disk:['Места хватит меньше чем на неделю','Диск vps-1: по прогнозу места хватит на\u00a06\u00a0дней'],diskOk:['Места на диске достаточно','Диск vps-1: места снова хватает'],wait:'Пульт ждёт пять минут, вдруг это просто связь',calm:'Тихо, писать не о чем',
 q:['Заведи в Пульте мои проекты, серверы и подписки','Что оплатить на этой неделе?'],a0:['Готово, завёл пять записей:','У my-app.dev не нашёл цену. Сколько вы за него платите?'],a1:'На этой неделе две оплаты:',
 projects:['Магазин','Лендинг','Дневник'],and:' и ',stops:(n,l,many)=>`Без ${n} ${many?'встанут':'встанет'} ${l}.`,needs:(p,l)=>`${p} держится на ${l}.`,theme:{dark:['Тёмная',' тема'],light:['Светлая',' тема']}};
const EN={loc:'en-US',names:['vps-1','Claude Pro','shop-bot.com','OpenRouter','my-app.dev'],prices:['$7','$20','$11','$14 left','$12'],kinds:['server','subscription','domain','balance','domain'],
 paid:'Paid',topped:'Topped up',late:n=>dEn(n)+' overdue',lasts:n=>`lasts ${dEn(n)}`,empty:'ran out',today:'today',Today:'Today',tomorrow:'tomorrow',inDays:n=>'in '+dEn(n),
 meters:['CPU','Memory','Disk'],pct:v=>v+'%',silent:n=>`silent for ${n} min`,open:'Open Pult',
 down:['Server not responding','vps-1 has been silent for 5 minutes. Down: Shop, Website'],up:['Server is back','vps-1 is responding again'],disk:['Less than a week of disk space left','vps-1 disk: about 6\u00a0days of space left'],diskOk:['Enough disk space','vps-1 disk: there is enough space again'],wait:'Pult waits five minutes in case it is just the connection',calm:'All quiet, nothing to send',
 q:['Add my projects, servers and subscriptions to Pult','What do I need to pay this week?'],a0:['Done, I added five items:','I couldn’t find a price for my-app.dev. How much do you pay for it?'],a1:'Two payments this week:',
 projects:['Shop','Website','Journal'],and:' and ',stops:(n,l)=>`Without ${n}, ${l} will go down.`,needs:(p,l)=>`${p} depends on ${l}.`,theme:{dark:['Dark',' theme'],light:['Light',' theme']}};
const L=root.lang=='en'?EN:RU;
const calm=matchMedia('(prefers-reduced-motion:reduce)');
/* одни и те же записи во всех примерах страницы */
const R=[[2,30],[6,30],[12,365],[19,30,1],[26,365]].map(([d,per,bal],i)=>({n:L.names[i],p:L.prices[i],d,per,bal}));
/* линии */
const PACE={green:[.3,1.5,1.5],yellow:[1,4,1.75],red:[2.3,7.5,2.25],idle:[.4,2.2,1.5]};let col={};
const cols=()=>{const c=getComputedStyle(root);for(const k in PACE)col[k]=c.getPropertyValue('--w-'+k).trim()};
const seen=new Set,io=new IntersectionObserver(es=>{es.forEach(e=>e.isIntersecting?seen.add(e.target):seen.delete(e.target));paint(performance.now())});
function line(g,x0,x1,y,tone,t,s,fixL){const[sp,am,lw]=PACE[tone],L=x1-x0;if(L<8)return;g.beginPath();for(let x=0;x<=L;x+=6){const e=Math.min(1,x/90),v=Math.sin(x/47+t*sp+s)*.55+Math.sin(x/83-t*sp*.7+s*2.3)*.45;const X=fixL?x0+x:x1-x;x?g.lineTo(X,y+v*am*e):g.moveTo(X,y)}g.strokeStyle=col[tone];g.lineWidth=lw;g.stroke()}
function paint(ms){const t=ms/1000;for(const c of seen){const b=c.getBoundingClientRect(),k=Math.min(2,devicePixelRatio||1);if(c.width!=Math.round(b.width*k)||c.height!=Math.round(b.height*k)){c.width=Math.round(b.width*k);c.height=Math.round(b.height*k)}const g=c.getContext('2d');g.setTransform(k,0,0,k,0,0);g.clearRect(0,0,b.width,b.height);
 if(c.dataset.band){for(let i=0;i<5;i++)line(g,0,b.width,14+i*8,c.dataset.band,t,i*.5,1);continue}
 const wide=innerWidth>860,sec=c.parentElement;if(wide){const ax=sec.querySelector('.r').getBoundingClientRect().left-b.left;const top=sec.classList.contains('hero')?156:30;for(let y=top,i=0;y<b.height-10;y+=48,i++)line(g,0,ax,y,'idle',t,i*1.7,0);if(sec.matches('.end'))for(let y=30,i=0;y<b.height-10;y+=48,i++)line(g,ax,b.width,y,'idle',t,i*1.3,1)}
 sec.querySelectorAll('[data-w]').forEach((e,i)=>{const q=e.getBoundingClientRect(),bar=e.querySelector('.bar').getBoundingClientRect();line(g,Math.max(bar.right-b.left,0),b.width,q.top+q.height/2-b.top,e.dataset.w,t,i*2.1,1)})}}
let f=0,last=0;(function loop(ms){if(!document.hidden&&!calm.matches&&ms-last>30){last=ms;paint(ms)}requestAnimationFrame(loop)})(0);
document.querySelectorAll('.wv').forEach(c=>io.observe(c));/* высота меняется и от адресной строки телефона при скролле: пересобираем только при новой ширине */
let vw=innerWidth;addEventListener('resize',()=>{if(innerWidth==vw)return;vw=innerWidth;rows();server(st,1);net();paint(performance.now())});
/* сроки */
const due=R.map(r=>r.d);let D=0;const RH=66,ul=$('#rows');
R.forEach((r,i)=>{const li=document.createElement('li');li.className='rw';li.innerHTML=`<div class="bar"></div><div class="t"><b>${r.n}</b><span></span></div><div class="e"><span>${r.p}</span><button class="pill" type="button" hidden>${r.bal?L.topped:L.paid}</button></div>`;li.querySelector('button').onclick=()=>{due[i]=D+Math.min(r.per,365);rows()};ul.append(li)});
function rows(){const W=ul.clientWidth,ord=R.map((r,i)=>i).sort((a,b)=>due[a]-due[b]);
 R.forEach((r,i)=>{const li=ul.children[i],n=due[i]-D,tone=n<=1?'red':n<=7?'yellow':'green',w=n<0?10:Math.max(26,Math.min(1,n/30)*W*.72),t=li.querySelector('.t');
 li.className='rw '+tone+(n<0?' late':'');li.dataset.w=tone;li.querySelector('.bar').style.width=w+'px';
 t.querySelector('span').textContent=n<0?L.late(-n):r.bal?(n?L.lasts(n):L.empty):n==0?L.today:n==1?L.tomorrow:L.inDays(n);
 t.style.marginLeft='';const fits=n>=0&&t.scrollWidth+34<w;li.classList.toggle('out',!fits);if(!fits)t.style.marginLeft=(n<0?14:w+6)+'px';
 const b=li.querySelector('button');b.hidden=n>7;const e=li.querySelector('.e'),pr=e.querySelector('span');pr.hidden=false;/* строка не влезла в экран — сумму прячем, срок и кнопка важнее */if(e.offsetLeft+e.offsetWidth>W+9)pr.hidden=true;li.style.transform=`translateY(${ord.indexOf(i)*RH}px)`});
 $('#out').textContent=D==1?L.tomorrow:D?L.inDays(D):L.today;$('#sc').setAttribute('aria-valuetext',D==1?L.tomorrow:D?L.inDays(D):L.today);const dt=new Date();dt.setDate(dt.getDate()+D);$('#day').textContent=D?dt.toLocaleDateString(L.loc,{day:'numeric',month:'long'}):L.Today;if(calm.matches)paint(0)}
/* палец, начавший на ползунке, может листать страницу: день меняем только после движения вбок или нажатия */
const sc=$('#sc');let hold=null;const setD=()=>{D=+sc.value;rows()};
sc.oninput=()=>{if(hold===null)setD()};
sc.onpointerdown=e=>{hold=e.pointerType=='touch'?e.clientX:null};
sc.onpointermove=e=>{if(hold!==null&&Math.abs(e.clientX-hold)>6){hold=null;setD()}};
sc.onpointerup=()=>{if(hold!==null){hold=null;setD()}};
sc.onpointercancel=()=>{if(hold!==null){hold=null;sc.value=D}};
/* сервер */
let st=null,tm=[];const M=[23,61,54].map((v,i)=>[L.meters[i],v]);
$('#mt').innerHTML=M.map(m=>`<div class="m"><div class="bar"></div><div class="t"><b>${m[0]}</b><span></span></div><div class="o"></div></div>`).join('');
const msg=(a,b)=>`<p class="who">Taskless</p><div class="msg"><b>${a}</b>${b}<i>${L.open}</i></div>`;
function server(s,fast){const was=st;st=s;tm.forEach(clearTimeout);tm=[];$('#sv').querySelectorAll('button').forEach(b=>b.setAttribute('aria-pressed',b.dataset.s==s));
 const set=(min)=>[...$('#mt').children].forEach((e,i)=>{const v=i==2&&s=='disk'?88:M[i][1],off=s=='down',y=s=='disk'&&i==2;e.className='m'+(off?' off':y?' yellow':'');e.dataset.w=off?'red':y?'yellow':'green';const w=v/100*(innerWidth>860?.78:.6)*e.clientWidth;e.style.setProperty('--w',w+'px');e.querySelector('span').textContent=off?'':L.pct(v);const t=e.querySelector('.t');t.style.marginLeft='';e.classList.remove('out');if(off||t.scrollWidth+34>w){e.classList.add('out');t.style.marginLeft=(off?14:w+6)+'px'}e.querySelector('.o').textContent=off?(i?'':L.silent(min)):y?L.lasts(6):''});
 const tg=$('#tg');if(s=='down'){const end=()=>{tg.innerHTML=msg(...L.down)};if(fast||calm.matches){set(5);end()}else{set(1);tg.innerHTML=`<p class="none">${L.wait}</p>`;for(let m=2;m<=5;m++)tm.push(setTimeout(()=>{set(m);if(m==5)end()},(m-1)*420))}}
 else{set();tg.innerHTML=s=='disk'?msg(...L.disk):was=='down'?msg(...L.up):was=='disk'?msg(...L.diskOk):`<p class="none">${L.calm}</p>`}
 if(calm.matches)setTimeout(()=>paint(0),30)}
$('#sv').onclick=e=>{const b=e.target.closest('button');if(b)server(b.dataset.s)};
/* ии */
const item=(r,i,x)=>`<li style="--i:${i}">${r.n}<span>${x}</span></li>`;
const QA=[[L.q[0],()=>`<p>${L.a0[0]}</p><ul>${R.map((r,i)=>item(r,i,L.kinds[i])).join('')}</ul><p>${L.a0[1]}</p>`],[L.q[1],()=>`<p>${L.a1}</p><ul>${R.slice(0,2).map((r,i)=>item(r,i,`${L.inDays(r.d)}, ${r.p}`)).join('')}</ul>`]];let qt;
function ask(i,fast){clearTimeout(qt);$('#qs').querySelectorAll('button').forEach((b,j)=>b.setAttribute('aria-pressed',i==j));const c=$('#chat');c.innerHTML=`<div class="me">${QA[i][0]}</div>`;const a=()=>c.insertAdjacentHTML('beforeend',`<div class="ai">${QA[i][1]()}</div>`);fast?a():qt=setTimeout(a,450)}
$('#qs').onclick=e=>{const b=e.target.closest('button');if(b)ask(+b.dataset.q)};
/* связи */
const PR=L.projects,ED=[[0,0],[0,1],[2,0],[3,0],[3,2],[4,2],[1,2]];let sel=['r',0];
$('#res').innerHTML=R.map((r,i)=>`<li><button type="button" data-k="r${i}">${r.n}</button></li>`).join('');$('#prj').innerHTML=PR.map((p,i)=>`<li><button type="button" data-k="p${i}">${p}</button></li>`).join('');
function net(){const N=$('#net'),b=N.getBoundingClientRect(),sv=N.querySelector('svg'),at=k=>N.querySelector(`[data-k="${k}"]`),on=ED.filter(e=>e[sel[0]=='r'?0:1]==sel[1]);
 sv.innerHTML=ED.map(e=>{const a=at('r'+e[0]).getBoundingClientRect(),z=at('p'+e[1]).getBoundingClientRect(),x0=a.right-b.left,y0=a.top+a.height/2-b.top,x1=z.left-b.left,y1=z.top+z.height/2-b.top,m=(x0+x1)/2;return `<path class="${on.includes(e)?'on':''}" d="M${x0} ${y0}C${m} ${y0} ${m} ${y1} ${x1} ${y1}"/>`}).sort((a,z)=>a.includes('"on"')-z.includes('"on"')).join('');
 N.querySelectorAll('button').forEach(x=>{const[k,i]=[x.dataset.k[0],+x.dataset.k[1]],me=k==sel[0]&&i==sel[1];x.setAttribute('aria-pressed',me);x.classList.toggle('hit',!me&&on.some(e=>e[k=='r'?0:1]==i)&&k!=sel[0])});
 const ls=on.map(e=>sel[0]=='r'?PR[e[1]]:R[e[0]].n),join=a=>a.length<2?a[0]:a.slice(0,-1).join(', ')+L.and+a.at(-1);
 $('#say').textContent=sel[0]=='r'?L.stops(R[sel[1]].n,join(ls),ls.length>1):L.needs(PR[sel[1]],join(ls))}
$('#net').onclick=e=>{const b=e.target.closest('button');if(b){sel=[b.dataset.k[0],+b.dataset.k[1]];net()}};
/* тема: тот же ключ pult.theme, что у приложения */
const THEME_KEY='pult.theme';
const systemDark=()=>matchMedia('(prefers-color-scheme:dark)').matches;
const readTheme=()=>{try{const s=localStorage.getItem(THEME_KEY);if(s=='light'||s=='dark')return s}catch(_){}return systemDark()?'dark':'light'};
const saveTheme=t=>{try{localStorage.setItem(THEME_KEY,t)}catch(_){}};
const theme=t=>{root.dataset.theme=t;{const w=L.theme[t=='dark'?'light':'dark'];$('#th').innerHTML=w[0]+`<span class="full">&nbsp;${w[1].trim()}</span>`};cols();paint(performance.now())};
theme(readTheme());$('#th').onclick=()=>{const t=root.dataset.theme=='dark'?'light':'dark';saveTheme(t);theme(t)};
rows();server('down',1);ask(0,1);net();
