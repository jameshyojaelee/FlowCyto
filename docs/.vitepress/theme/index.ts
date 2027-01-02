import DefaultTheme from 'vitepress/theme';
import { withBase, type Theme } from 'vitepress';
import './custom.css';
import './handbook.css';
import HeroCytometryPlate from '../components/HeroCytometryPlate.vue';
import CytometryLabs from '../components/CytometryLabs.vue';
import FlowCytoHandbook from '../components/FlowCytoHandbook.vue';

const theme: Theme = {
  extends: DefaultTheme,
  enhanceApp({ app }) {
    app.config.globalProperties.$withBase = withBase;
    app.component('HeroCytometryPlate', HeroCytometryPlate);
    app.component('CytometryLabs', CytometryLabs);
    app.component('FlowCytoHandbook', FlowCytoHandbook);
  },
};

export default theme;
