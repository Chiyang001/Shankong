'use strict';

// Shared inline SVG symbols for the desktop and Android avatar pickers.
document.body.insertAdjacentHTML('afterbegin', `<svg class="icon-sprite" xmlns="http://www.w3.org/2000/svg" width="0" height="0" aria-hidden="true">
    <defs>
      <g id="pet-eyes" fill="#302637">
        <ellipse cx="36" cy="53" rx="3.7" ry="4.6"/><ellipse cx="64" cy="53" rx="3.7" ry="4.6"/>
        <g fill="white"><circle cx="35" cy="51" r="1.35"/><circle cx="63" cy="51" r="1.35"/></g>
      </g>
      <g id="pet-blush" fill="#fb8988" opacity=".68">
        <ellipse cx="27" cy="61" rx="5.5" ry="3.2"/><ellipse cx="73" cy="61" rx="5.5" ry="3.2"/>
      </g>
      <g id="pet-smile">
        <path fill="#392a33" d="M45 57q5-3 10 0 0 4-5 5-5-1-5-5"/>
        <path d="M43 63q3 5 7-1 4 6 7 1" fill="none" stroke="#392a33" stroke-linecap="round" stroke-width="2.3"/>
      </g>
      <path id="pet-head" d="M15 56Q15 22 50 22T85 56Q88 82 50 82T15 56"/>
    </defs>
    <symbol id="avatar-tabby" data-avatar="橘子猫" viewBox="0 0 100 100">
      <rect width="100" height="100" fill="#a0e7da"/>
      <path fill="#f89d45" d="M17 47Q12 8 21 14L43 29H57L79 14Q88 8 83 47Z"/>
      <path fill="#ffcdab" d="M22 39 21 21 36 33M78 39 79 21 64 33"/>
      <use href="#pet-head" fill="#ffb356"/>
      <path fill="#e07931" d="M37 24Q40 41 45 23M46 22Q50 49 54 22M55 23Q60 41 63 24M15 50l12 4-12 3m70-7-12 4 12 3"/>
      <path fill="#fff7e4" d="M18 69Q36 68 44 54Q50 46 56 54Q64 68 82 69Q75 82 50 82T18 69"/>
      <use href="#pet-eyes"/><use href="#pet-blush"/><use href="#pet-smile"/>
    </symbol>
    <symbol id="avatar-panda" data-avatar="竹叶熊猫" viewBox="0 0 100 100">
      <rect width="100" height="100" fill="#cee7a5"/>
      <g fill="#30333f"><circle cx="24" cy="31" r="14"/><circle cx="76" cy="31" r="14"/></g>
      <use href="#pet-head" fill="#fffefa"/>
      <g fill="#353743"><ellipse cx="33" cy="53" rx="10" ry="13" transform="rotate(30 33 53)"/><ellipse cx="67" cy="53" rx="10" ry="13" transform="rotate(-30 67 53)"/></g>
      <use href="#pet-eyes" y="-2"/><use href="#pet-blush" y="5"/><use href="#pet-smile"/>
      <path fill="#4eaa66" d="M50 27Q35 32 34 15Q51 13 50 27M51 27Q51 10 66 10Q68 23 51 27"/>
    </symbol>
    <symbol id="avatar-bunny" data-avatar="桃桃兔" viewBox="0 0 100 100">
      <rect width="100" height="100" fill="#ffbecd"/>
      <path fill="#fffaf4" d="M28 47Q13 4 33 9Q42 11 44 35H56Q58 11 67 9Q87 4 72 47Z"/>
      <path fill="#ffafa9" d="M32 39Q24 14 32 15Q37 16 39 34M68 39Q76 14 68 15Q63 16 61 34"/>
      <ellipse fill="#fffaf4" cx="50" cy="59" rx="34" ry="27"/>
      <use href="#pet-eyes" y="2"/><use href="#pet-blush" y="3"/><use href="#pet-smile" y="1"/>
    </symbol>
    <symbol id="avatar-penguin" data-avatar="冰川企鹅" viewBox="0 0 100 100">
      <rect width="100" height="100" fill="#a9dffa"/>
      <path fill="#223751" d="M13 88Q8 17 47 18L41 10Q51 10 55 19Q90 21 87 88Z"/>
      <path fill="#fff" d="M22 89Q12 23 50 38Q88 23 78 89Z"/>
      <use href="#pet-eyes"/><use href="#pet-blush"/>
      <path fill="#ffad32" d="M40 61Q50 52 60 61Q50 73 40 61"/>
      <path fill="#fa7354" d="M16 74Q50 84 84 74L86 86Q50 100 14 86Z"/>
    </symbol>
    <symbol id="avatar-shiba" data-avatar="奶油柴犬" viewBox="0 0 100 100">
      <rect width="100" height="100" fill="#ffdf96"/>
      <path fill="#c7733b" d="M14 51Q14 6 27 16L44 34H56L73 16Q86 6 86 51Z"/>
      <use href="#pet-head" fill="#ed9846"/>
      <path fill="#fff6de" d="M15 54Q24 55 32 62Q50 39 68 62Q76 55 85 54Q88 82 50 82T15 54"/>
      <path stroke="#fff6de" stroke-width="5" stroke-linecap="round" d="m32 41 5-2m26 0 5 2"/>
      <use href="#pet-eyes" y="-3"/><path fill="#f7807e" d="M44 63Q50 84 56 63Z"/><use href="#pet-smile" y="-2"/>
    </symbol>
    <symbol id="avatar-frog" data-avatar="荷叶蛙" viewBox="0 0 100 100">
      <rect width="100" height="100" fill="#dcddff"/>
      <g fill="#85ca78"><circle cx="29" cy="37" r="16"/><circle cx="71" cy="37" r="16"/><ellipse cx="50" cy="58" rx="38" ry="26"/></g>
      <g fill="#fffde8"><circle cx="29" cy="37" r="10"/><circle cx="71" cy="37" r="10"/><ellipse cx="50" cy="69" rx="28" ry="15"/></g>
      <use href="#pet-eyes" transform="translate(-25 -16) scale(1.5 1)"/>
      <use href="#pet-blush" y="-6"/>
      <path d="M36 62Q50 77 64 62" fill="none" stroke="#244442" stroke-width="3.2" stroke-linecap="round"/>
    </symbol>
    <symbol id="avatar-koala" data-avatar="桉树考拉" viewBox="0 0 100 100">
      <rect width="100" height="100" fill="#ffd6b0"/>
      <g fill="#8795ae"><circle cx="20" cy="40" r="18"/><circle cx="80" cy="40" r="18"/></g>
      <g fill="#ffc5c2"><circle cx="20" cy="40" r="11"/><circle cx="80" cy="40" r="11"/></g>
      <use href="#pet-head" fill="#acbcd2"/>
      <use href="#pet-eyes" y="-3"/><use href="#pet-blush"/>
      <ellipse cx="50" cy="58" rx="8" ry="11" fill="#26354a"/>
      <ellipse cx="48" cy="52" rx="3" ry="2" fill="#52627c"/>
    </symbol>
    <symbol id="avatar-fox" data-avatar="枫叶狐" viewBox="0 0 100 100">
      <rect width="100" height="100" fill="#f4c1a6"/>
      <path fill="#95472e" d="M18 48Q13 11 21 14L42 29H58L79 14Q87 11 82 48Z"/>
      <path fill="#eb672c" d="M11 60Q25 26 50 26T89 60Q76 77 50 85Q24 77 11 60"/>
      <path fill="#fff0d9" d="M11 60Q29 47 50 69Q71 47 89 60Q76 77 50 85Q24 77 11 60"/>
      <path d="M29 51q6-8 12 0m18 0q6-8 12 0" fill="none" stroke="#421e23" stroke-width="3.5" stroke-linecap="round"/>
      <path fill="#421e23" d="M43 65q7-4 14 0-7 13-14 0"/>
      <use href="#pet-blush"/>
    </symbol>
    <symbol id="avatar-chick" data-avatar="蛋黄啾" viewBox="0 0 100 100">
      <rect width="100" height="100" fill="#bcece8"/>
      <path fill="#f6ac31" d="M49 31Q31 10 41 10Q47 10 50 21Q57 6 63 14Q65 21 49 31"/>
      <use href="#pet-head" fill="#ffdf62"/>
      <use href="#pet-eyes" y="-2"/><use href="#pet-blush"/>
      <ellipse cx="50" cy="60" rx="11" ry="7" fill="#f28436"/>
      <path stroke="#ba5422" stroke-width="2" d="M40 60h20"/>
    </symbol>
    <symbol id="avatar-bear" data-avatar="可可熊" viewBox="0 0 100 100">
      <rect width="100" height="100" fill="#b9dbfd"/>
      <g fill="#ae714d"><circle cx="24" cy="32" r="14"/><circle cx="76" cy="32" r="14"/></g>
      <g fill="#693e34"><circle cx="24" cy="32" r="8"/><circle cx="76" cy="32" r="8"/></g>
      <use href="#pet-head" fill="#bc8056"/>
      <ellipse fill="#ffe1b9" cx="50" cy="62" rx="15" ry="12"/>
      <use href="#pet-eyes" y="-3"/><use href="#pet-blush"/><use href="#pet-smile"/>
    </symbol>
    <symbol id="avatar-pig" data-avatar="棉花糖猪" viewBox="0 0 100 100">
      <rect width="100" height="100" fill="#ffedb8"/>
      <path fill="#eb8392" d="M13 41Q7 13 37 22L24 45M87 41Q93 13 63 22L76 45"/>
      <use href="#pet-head" fill="#ffb4bd"/>
      <use href="#pet-eyes" y="-5"/><use href="#pet-blush"/>
      <ellipse fill="#fa8898" cx="50" cy="63" rx="14" ry="10"/>
      <g fill="#883f52"><ellipse cx="45" cy="63" rx="2.4" ry="4"/><ellipse cx="55" cy="63" rx="2.4" ry="4"/></g>
    </symbol>
    <symbol id="avatar-owl" data-avatar="星夜猫头鹰" viewBox="0 0 100 100">
      <rect width="100" height="100" fill="#b8baf0"/>
      <path fill="#514980" d="M17 18 41 28H59L83 18Q80 32 85 50Q93 86 50 86T15 50Q20 32 17 18"/>
      <g fill="#fff1d6"><circle cx="33" cy="49" r="17"/><circle cx="67" cy="49" r="17"/></g>
      <g fill="#332d4e"><circle cx="34" cy="49" r="10"/><circle cx="66" cy="49" r="10"/></g>
      <g fill="#fff"><circle cx="31" cy="46" r="3.5"/><circle cx="63" cy="46" r="3.5"/></g>
      <path fill="#ffb93e" d="m43 59 7-5 7 5-7 9Z"/>
      <path d="m33 71 4 4 4-4m5 2 4 4 4-4m5-2 4 4 4-4" stroke="#bbb3dc" stroke-width="2.6" fill="none"/>
    </symbol>
  </svg>`);
