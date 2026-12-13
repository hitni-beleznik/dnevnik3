import './styles.css';

export const metadata = {
  title:'Отворени регистар',
  description:'Школска евиденција за наставнике и родитеље',
  manifest:'/manifest.webmanifest',
  icons:{ icon:'/mark.svg',apple:'/icon-192.png' },
};

export default function Layout({ children }) {
  return <html lang="sr-Cyrl"><body>
    <div className="demo" id="demo-ribbon">DEMO · Измишљени подаци</div>
    {children}
  </body></html>;
}
