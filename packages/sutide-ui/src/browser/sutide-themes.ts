// *****************************************************************************
// SutIDE themes: airy, Apple-inspired light and dark themes built from one palette shape.
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

export const SUTIDE_LIGHT_THEME_ID = 'sutide-light';
export const SUTIDE_DARK_THEME_ID = 'sutide-dark';

interface Palette {
    canvas: string;      // window background behind the cards
    card: string;        // editor / panel surface
    raised: string;      // menus, popups, quick input
    text: string;
    secondary: string;
    tertiary: string;
    accent: string;
    accentHover: string;
    hairline: string;
    hover: string;
    pressed: string;
    inputBorder: string;
    secondaryButton: string;
    secondaryButtonHover: string;
    lineNumber: string;
    shadow: string;
    scrollbar: string;   // rgb hex without alpha
    syntax: {
        comment: string;
        keyword: string;
        string: string;
        number: string;
        type: string;
        func: string;
        variable: string;
        constant: string;
        property: string;
    };
}

const a = (hex: string, alpha: string): string => hex + alpha;

const light: Palette = {
    canvas: '#f5f5f7',
    card: '#ffffff',
    raised: '#fffffff5',
    text: '#1d1d1f',
    secondary: '#6e6e73',
    tertiary: '#a1a1a6',
    accent: '#0071e3',
    accentHover: '#0077ed',
    hairline: '#0000000f',
    hover: '#0000000a',
    pressed: '#00000012',
    inputBorder: '#d2d2d7',
    secondaryButton: '#e8e8ed',
    secondaryButtonHover: '#dcdce1',
    lineNumber: '#c7c7cc',
    shadow: '#0000001a',
    scrollbar: '#000000',
    syntax: {
        comment: '#8a8a8e',
        keyword: '#ad3da4',
        string: '#d12f1b',
        number: '#272ad8',
        type: '#3e8087',
        func: '#326d74',
        variable: '#1d1d1f',
        constant: '#3900a0',
        property: '#3900a0'
    }
};

// macOS dark mode: near-black canvas, slightly lifted cards, Xcode dark syntax colors.
const dark: Palette = {
    canvas: '#111113',
    card: '#1c1c1e',
    raised: '#2c2c2ef5',
    text: '#f5f5f7',
    secondary: '#98989d',
    tertiary: '#636366',
    accent: '#0a84ff',
    accentHover: '#409cff',
    hairline: '#ffffff14',
    hover: '#ffffff0d',
    pressed: '#ffffff17',
    inputBorder: '#3a3a3c',
    secondaryButton: '#3a3a3c',
    secondaryButtonHover: '#48484a',
    lineNumber: '#48484a',
    shadow: '#00000066',
    scrollbar: '#ffffff',
    syntax: {
        comment: '#7f8c98',
        keyword: '#fc5fa3',
        string: '#fc6a5d',
        number: '#d0bf69',
        type: '#5dd8ff',
        func: '#67b7a4',
        variable: '#f5f5f7',
        constant: '#a167e6',
        property: '#a167e6'
    }
};

const clear = '#00000000';

function buildTheme(name: string, base: string, p: Palette): object {
    const s = p.syntax;
    return {
        $schema: 'vscode://schemas/color-theme',
        name,
        include: base,
        // Xcode-inspired syntax colors
        tokenColors: [
            { scope: ['comment', 'punctuation.definition.comment'], settings: { foreground: s.comment, fontStyle: 'italic' } },
            {
                scope: ['keyword', 'storage', 'storage.type', 'storage.modifier', 'keyword.control', 'keyword.operator.new',
                    'keyword.operator.expression', 'variable.language', 'constant.language'],
                settings: { foreground: s.keyword, fontStyle: '' }
            },
            { scope: ['string', 'string.quoted', 'string.template', 'punctuation.definition.string'], settings: { foreground: s.string } },
            { scope: ['constant.numeric', 'constant.character'], settings: { foreground: s.number } },
            { scope: ['entity.name.type', 'entity.name.class', 'support.type', 'support.class', 'entity.other.inherited-class'], settings: { foreground: s.type } },
            { scope: ['entity.name.function', 'support.function', 'meta.function-call'], settings: { foreground: s.func } },
            { scope: ['variable', 'variable.other', 'variable.parameter', 'meta.object-literal.key'], settings: { foreground: s.variable } },
            { scope: ['variable.other.constant', 'variable.other.enummember'], settings: { foreground: s.constant } },
            { scope: ['support.type.property-name', 'entity.other.attribute-name'], settings: { foreground: s.property } },
            { scope: ['entity.name.tag'], settings: { foreground: s.keyword } },
            { scope: ['punctuation', 'meta.brace'], settings: { foreground: s.variable } }
        ],
        colors: {
            'foreground': p.text,
            'descriptionForeground': p.secondary,
            'disabledForeground': p.tertiary,
            'errorForeground': '#ff453a',
            'focusBorder': a(p.accent, '59'),
            'contrastBorder': clear,
            'widget.shadow': p.shadow,
            'widget.border': p.hairline,
            'selection.background': a(p.accent, '33'),
            'icon.foreground': p.secondary,
            'sash.hoverBorder': a(p.accent, '66'),
            'textLink.foreground': p.accent,
            'textLink.activeForeground': p.accentHover,

            // Window chrome
            'titleBar.activeBackground': p.canvas,
            'titleBar.inactiveBackground': p.canvas,
            'titleBar.activeForeground': p.text,
            'titleBar.border': clear,
            'menubar.selectionBackground': p.pressed,
            'menubar.selectionForeground': p.text,
            'menu.background': p.raised,
            'menu.foreground': p.text,
            'menu.selectionBackground': p.accent,
            'menu.selectionForeground': '#ffffff',
            'menu.separatorBackground': p.hairline,
            'menu.border': p.hairline,

            // Activity bar (left icon rail)
            'activityBar.background': p.canvas,
            'activityBar.foreground': p.text,
            'activityBar.inactiveForeground': p.tertiary,
            'activityBar.activeBorder': clear,
            'activityBar.activeBackground': clear,
            'activityBar.border': clear,
            'activityBarBadge.background': p.accent,
            'activityBarBadge.foreground': '#ffffff',

            // Side bar
            'sideBar.background': p.canvas,
            'sideBar.foreground': p.text,
            'sideBar.border': clear,
            'sideBarTitle.foreground': p.secondary,
            'sideBarSectionHeader.background': clear,
            'sideBarSectionHeader.foreground': p.secondary,
            'sideBarSectionHeader.border': clear,

            // Lists and trees
            'list.activeSelectionBackground': a(p.accent, '33'),
            'list.activeSelectionForeground': p.text,
            'list.activeSelectionIconForeground': p.accent,
            'list.inactiveSelectionBackground': p.pressed,
            'list.inactiveSelectionForeground': p.text,
            'list.focusBackground': a(p.accent, '1f'),
            'list.focusOutline': clear,
            'list.focusAndSelectionOutline': clear,
            'list.hoverBackground': p.hover,
            'list.highlightForeground': p.accent,
            'tree.indentGuidesStroke': p.hairline,

            // Editor groups and tabs
            'editorGroupHeader.tabsBackground': p.canvas,
            'editorGroupHeader.tabsBorder': clear,
            'editorGroupHeader.noTabsBackground': p.canvas,
            'editorGroup.border': clear,
            'editorGroup.emptyBackground': p.canvas,
            'tab.activeBackground': p.card,
            'tab.unfocusedActiveBackground': p.card,
            'tab.inactiveBackground': clear,
            'tab.hoverBackground': p.hover,
            'tab.unfocusedHoverBackground': p.hover,
            'tab.activeForeground': p.text,
            'tab.inactiveForeground': p.secondary,
            'tab.unfocusedActiveForeground': p.text,
            'tab.unfocusedInactiveForeground': p.secondary,
            'tab.border': clear,
            'tab.activeBorder': clear,
            'tab.activeBorderTop': clear,
            'tab.unfocusedActiveBorder': clear,
            'tab.unfocusedActiveBorderTop': clear,
            'tab.hoverBorder': clear,

            // Editor
            'editor.background': p.card,
            'editor.foreground': p.text,
            'editorGutter.background': p.card,
            'editor.lineHighlightBackground': p.hover,
            'editor.lineHighlightBorder': clear,
            'editorLineNumber.foreground': p.lineNumber,
            'editorLineNumber.activeForeground': p.secondary,
            'editor.selectionBackground': a(p.accent, '40'),
            'editor.inactiveSelectionBackground': a(p.accent, '22'),
            'editorCursor.foreground': p.accent,
            'editorIndentGuide.background1': p.hairline,
            'editorIndentGuide.activeBackground1': p.pressed,
            'editorWidget.background': p.card,
            'editorWidget.border': p.hairline,
            'editorSuggestWidget.background': p.card,
            'editorSuggestWidget.border': p.hairline,
            'editorSuggestWidget.selectedBackground': a(p.accent, '33'),
            'editorHoverWidget.background': p.card,
            'editorHoverWidget.border': p.hairline,
            'breadcrumb.foreground': p.secondary,
            'breadcrumb.background': p.card,

            // Panel (terminal, problems, output)
            'panel.background': p.card,
            'panel.border': clear,
            'panelTitle.activeForeground': p.text,
            'panelTitle.inactiveForeground': p.secondary,
            'panelTitle.activeBorder': p.accent,
            'terminal.background': p.card,
            'terminal.foreground': p.text,

            // Status bar
            'statusBar.background': p.canvas,
            'statusBar.foreground': p.secondary,
            'statusBar.border': clear,
            'statusBar.noFolderBackground': p.canvas,
            'statusBar.noFolderForeground': p.secondary,
            'statusBar.debuggingBackground': '#ff9f0a',
            'statusBar.debuggingForeground': '#ffffff',
            'statusBarItem.hoverBackground': p.pressed,
            'statusBarItem.activeBackground': p.pressed,
            'statusBarItem.remoteBackground': p.canvas,
            'statusBarItem.remoteForeground': p.secondary,

            // Controls
            'button.background': p.accent,
            'button.foreground': '#ffffff',
            'button.hoverBackground': p.accentHover,
            'button.secondaryBackground': p.secondaryButton,
            'button.secondaryForeground': p.text,
            'button.secondaryHoverBackground': p.secondaryButtonHover,
            'button.border': clear,
            'input.background': p.card,
            'input.foreground': p.text,
            'input.border': p.inputBorder,
            'input.placeholderForeground': p.tertiary,
            'inputOption.activeBorder': p.accent,
            'dropdown.background': p.card,
            'dropdown.border': p.inputBorder,
            'checkbox.background': p.card,
            'checkbox.border': p.inputBorder,
            'badge.background': p.secondaryButton,
            'badge.foreground': p.text,
            'progressBar.background': p.accent,

            // Quick input, notifications
            'quickInput.background': p.raised,
            'quickInput.foreground': p.text,
            'quickInputList.focusBackground': a(p.accent, '33'),
            'quickInputList.focusForeground': p.text,
            'pickerGroup.border': p.hairline,
            'pickerGroup.foreground': p.secondary,
            'notifications.background': p.raised,
            'notifications.foreground': p.text,
            'notifications.border': p.hairline,
            'notificationCenterHeader.background': p.raised,
            'notificationToast.border': p.hairline,

            // Scrollbars
            'scrollbar.shadow': clear,
            'scrollbarSlider.background': a(p.scrollbar, '1f'),
            'scrollbarSlider.hoverBackground': a(p.scrollbar, '33'),
            'scrollbarSlider.activeBackground': a(p.scrollbar, '47'),

            'welcomePage.background': p.card
        }
    };
}

export const sutideLightThemeJson = buildTheme('SutIDE Light', './light_plus.json', light);
export const sutideDarkThemeJson = buildTheme('SutIDE Dark', './dark_plus.json', dark);
