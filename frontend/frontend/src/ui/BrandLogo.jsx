import React, { useId } from 'react';
import anta from '../assets/anta.png';
import columbia from '../assets/columbia.jpg';
import biore from '../assets/biore.png';
import ecco from '../assets/ecco.png';
import ck from '../assets/ck.png';
import rapido from '../assets/rapido.jpg';
import swisse from '../assets/swisse.svg';
import vans from '../assets/vans.svg';
import laneige from '../assets/laneige.svg';
import sulwhasoo from '../assets/sulwhasoo.png';
import coach from '../assets/coach.png';
import innisfree from '../assets/innisfree.png';
import hera from '../assets/hera.svg';
import ryo from '../assets/ryo.png';
import aestura from '../assets/aestura.png';
import abercrombie from '../assets/brands/anf.png';
import hollister from '../assets/brands/hollister.svg';
import amorepacific from '../assets/brands/amorepacific.png';
import nike from '../assets/brands/nike.svg';
import rituals from '../assets/brands/rituals.svg';
import lawson from '../assets/brands/lawson.png';
import nespresso from '../assets/brands/nespresso.svg';
import bape from '../assets/brands/bape.png';
import aape from '../assets/brands/aape.png';
import crocs from '../assets/brands/crocs.svg';
import disney from '../assets/brands/hong-kong-disneyland.svg';
import bosch from '../assets/brands/bosch.svg';
import thomBrowne from '../assets/brands/thom-browne.svg';
import loroPiana from '../assets/brands/loro-piana.png';
import armani from '../assets/brands/armani.svg';
import pns from '../assets/brands/pns.svg';
import tommy from '../assets/brands/tommy.svg';
import descente from '../assets/brands/descente.svg';
import swisseOrbit from '../assets/brands/swisse-orbit.svg';
import ritualsOrbit from '../assets/brands/rituals-orbit.svg';
import vanguard from '../assets/brands/vanguard.png';
import './BrandLogo.css';

const logos = {
  VANGUARD:[vanguard,596,102,'0 45 122 52'],
  ABERCROMBIE:[abercrombie,150,14,'0 0 150 14'],
  HOLLISTER:[hollister,58,13,'0 0 58 13'],
  AMOREPACIFIC:[amorepacific,300,30,'0 0 300 30'],
  NIKE:[nike,24,24,'2 8 20 8'],
  RITUALS:[rituals,32,31,'0 0 32 31'],
  LAWSON:[lawson,140,21,'0 0 140 21'],
  NESPRESSO:[nespresso,192.756,192.756,'8 76 176 42'],
  BAPE:[bape,250,80,'0 0 250 80'],
  AAPE:[aape,142,142,'0 0 142 142'],
  CROCS:[crocs,118,25,'0 0 118 25'],
  DISNEY:[disney,482.4,126.1,'0 0 482.4 126.1'],
  THOM_BROWNE:[thomBrowne,2000,834.25,'160 180 1680 480'],
  LORO_PIANA:[loroPiana,400,84,'0 0 400 84'],
  ARMANI:[armani,101,24,'0 0 101 24'],
  PNS:[pns,106,40,'0 0 106 40'],
  TOMMY:[tommy,199.18,11.07,'0 0 199.18 11.07'],
  DESCENTE:[descente,734,118,'0 0 734 118'],

  ANTA:[anta,950,764,'106 181 752 422'],
  GELUNBIYA:[columbia,577,511,'26 228 509 119'],
  BIORE:[biore,323,209,'56 33 216 136'],
  BOSH:[bosch,433,97,'0 0 433 97'],
  ECCO:[ecco,781,356,'65 70 635 194'],
  CK:[ck,809,576,'114 42 552 508'],
  RAPIDO:[rapido,180,60,'0 0 180 60'],
  SWISSE:[swisse,500,183.271,'0 0 500 183.271'],
  VANS:[vans,138.47,80.65,'0 0 138.47 80.65'],
  LANEIGE:[laneige,984,173.7,'0 0 984 173.7'],
  SULWHASOO:[sulwhasoo,220,43,'0 0 220 43'],
  COACH:[coach,480,48,'120 5 240 38'],
  INNISFREE:[innisfree,200,200,'0 70 200 65'],
  HERA:[hera,841.89,183.25,'0 0 841.89 183.25'],
  RYO:[ryo,79,30,'0 0 79 30'],
  AESTURA:[aestura,198,30,'0 0 198 30'],
};
const groups = {SWS_COACH:['SULWHASOO','COACH'], AMORE:['INNISFREE','HERA','RYO','AESTURA']};
const memberNames = {SULWHASOO:'Sulwhasoo 雪花秀',COACH:'COACH 蔻驰',INNISFREE:'Innisfree 悦诗风吟',HERA:'HERA 赫妍',RYO:'RYO 吕',AESTURA:'AESTURA 瑷丝特兰'};
// Display artwork only. Core remains the sole brand/alias/authorization authority.
const artworkByName = new Map([
  ['华润零售','VANGUARD'], ['abercrombie & fitch','ABERCROMBIE'], ['爱茉莉','AMOREPACIFIC'],
  ['罗森','LAWSON'], ['香港迪士尼','DISNEY'], ['博世','BOSH'],
  ['thom browne','THOM_BROWNE'], ['loro piana','LORO_PIANA'],
  ['tommy hilfiger','TOMMY'], ['descente (迪桑特)','DESCENTE'], ['descente(迪桑特)','DESCENTE'],

  ['安踏','ANTA'], ['columbia','GELUNBIYA'], ['哥伦比亚','GELUNBIYA'],
  ['碧柔','BIORE'], ['calvin klein','CK'], ['蔻驰','COACH'], ['雪花秀','SULWHASOO'],
  ['兰芝','LANEIGE'], ['悦诗风吟','INNISFREE'], ['爱步','ECCO'],
]);

function artworkCode(code, name) {
  if (Object.hasOwn(logos, code) || Object.hasOwn(groups, code)) return code;
  const key = name?.normalize('NFKC').trim().toLowerCase() ?? '';
  return artworkByName.get(key) || (Object.hasOwn(logos, key.toUpperCase()) ? key.toUpperCase() : null);
}

export function hasBrandArtwork(code, name) {
  return artworkCode(code,name) !== null;
}

// Original dark-on-white uploads need their white matte removed for the galaxy.
// SVG filters operate on the source image; geometry and source files stay intact.
const matteArtwork = new Set(['VANGUARD','ANTA','GELUNBIYA','BIORE','ECCO','CK','RAPIDO','INNISFREE']);
const whiteArtwork = new Set(['DESCENTE','LORO_PIANA']);
const orbitArtwork = {SWISSE:swisseOrbit,RITUALS:ritualsOrbit};

function Mark({code, orbit = false}) {
  const filterId = useId().replaceAll(':','');
  const logo = logos[code];
  if (!logo) return null;
  const removeMatte = orbit && matteArtwork.has(code);
  return <svg className="brand-logo-artwork" data-brand={code} viewBox={logo[3]} preserveAspectRatio="xMidYMid meet" aria-hidden="true" focusable="false">
    {removeMatte && <defs><filter id={filterId} colorInterpolationFilters="sRGB">
      <feColorMatrix type="matrix" values="0 0 0 0 1  0 0 0 0 1  0 0 0 0 1  -.2126 -.7152 -.0722 0 1"/>
      <feComposite in2="SourceAlpha" operator="in"/>
    </filter></defs>}
    <image href={(orbit && orbitArtwork[code]) || logo[0]} width={logo[1]} height={logo[2]} filter={removeMatte ? `url(#${filterId})` : undefined} style={{filter:removeMatte ? undefined : orbit ? 'brightness(0) invert(1)' : whiteArtwork.has(code) ? 'brightness(0)' : undefined}} />
  </svg>;
}

export default function BrandLogo({code, name, label,layout}) {
  const asset = artworkCode(code,name);
  if (!asset) {
    if (layout === 'orbit' || layout === 'wall') return <span className="brand-name-mark">{name}</span>;
    const words = name?.trim().split(/\s+/) ?? [];
    const mark = words.length > 1 ? words.slice(0,2).map(word=>Array.from(word)[0]).join('') : Array.from(words[0] || '·').slice(0,2).join('');
    return <span className="brand-logo-set" aria-hidden="true"><span className="brand-logo-monogram">{mark}</span></span>;
  }
  const members = groups[asset] || [asset];
  const expanded=layout==='download' && members.length>1;
  const preview=layout==='preview' && members.length>1;
  const shown=preview && members.length>2 ? members.slice(0,1) : members;
  return <span className={`brand-logo-set${members.length>1 ? ' is-composite' : ''}${expanded ? ' is-download' : ''}${preview ? ' is-preview' : ''}`} data-group={asset} role={label ? 'img' : undefined} aria-label={label} aria-hidden={label ? undefined : true}>{shown.map(member=>expanded ? <span className="brand-logo-member" key={member}><Mark code={member} orbit={layout==='orbit'}/><span>{memberNames[member]}</span></span> : <Mark code={member} key={member} orbit={layout==='orbit'}/>)}{shown.length<members.length && <span className="brand-logo-more" aria-hidden="true">…</span>}</span>;
}
