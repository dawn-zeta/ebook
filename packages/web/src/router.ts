import { createRouter, createWebHistory } from 'vue-router';
import SearchView from './views/SearchView.vue';
import LibraryView from './views/LibraryView.vue';
import DownloadsView from './views/DownloadsView.vue';
import SourcesView from './views/SourcesView.vue';
import PolicyView from './views/PolicyView.vue';
import BackupView from './views/BackupView.vue';
import UpdateView from './views/UpdateView.vue';
import ReaderView from './views/ReaderView.vue';
import OnlineReaderView from './views/OnlineReaderView.vue';

export const router = createRouter({
  history: createWebHistory(),
  routes: [
    { path: '/', name: 'search', component: SearchView },
    { path: '/library', name: 'library', component: LibraryView },
    { path: '/downloads', name: 'downloads', component: DownloadsView },
    { path: '/sources', name: 'sources', component: SourcesView },
    { path: '/policy', name: 'policy', component: PolicyView },
    { path: '/backup', name: 'backup', component: BackupView },
    { path: '/update', name: 'update', component: UpdateView },
    { path: '/read/:id', name: 'reader', component: ReaderView },
    { path: '/online-read', name: 'online-read', component: OnlineReaderView },
    { path: '/:pathMatch(.*)*', redirect: '/' },
  ],
  scrollBehavior(_to, _from, savedPosition) {
    return savedPosition ?? { top: 0 };
  },
});
