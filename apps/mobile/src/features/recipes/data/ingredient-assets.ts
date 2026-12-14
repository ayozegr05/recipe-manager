import type { ImageSourcePropType } from 'react-native';
import avocadoImg from '../../../../assets/demo/ingredients/avocado.jpg';
import bakingPowderImg from '../../../../assets/demo/ingredients/baking-powder.jpg';
import beanSproutsImg from '../../../../assets/demo/ingredients/bean-sprouts.jpg';
import bellPepperImg from '../../../../assets/demo/ingredients/bell-pepper.jpg';
import blackOlivesImg from '../../../../assets/demo/ingredients/black-olives.jpg';
import blackPepperImg from '../../../../assets/demo/ingredients/black-pepper.jpg';
import breadImg from '../../../../assets/demo/ingredients/bread.jpg';
import butterImg from '../../../../assets/demo/ingredients/butter.jpg';
import chickenImg from '../../../../assets/demo/ingredients/chicken.jpg';
import chickenStockImg from '../../../../assets/demo/ingredients/chicken-stock.jpg';
import chickpeasImg from '../../../../assets/demo/ingredients/chickpeas.jpg';
import cilantroImg from '../../../../assets/demo/ingredients/cilantro.jpg';
import cocoaImg from '../../../../assets/demo/ingredients/cocoa.jpg';
import coffeeImg from '../../../../assets/demo/ingredients/coffee.jpg';
import cucumberImg from '../../../../assets/demo/ingredients/cucumber.jpg';
import cuminImg from '../../../../assets/demo/ingredients/cumin.jpg';
import eggImg from '../../../../assets/demo/ingredients/egg.jpg';
import eggplantImg from '../../../../assets/demo/ingredients/eggplant.jpg';
import fetaImg from '../../../../assets/demo/ingredients/feta.jpg';
import fishSauceImg from '../../../../assets/demo/ingredients/fish-sauce.jpg';
import flourImg from '../../../../assets/demo/ingredients/flour.jpg';
import garlicImg from '../../../../assets/demo/ingredients/garlic.jpg';
import greenBeansImg from '../../../../assets/demo/ingredients/green-beans.jpg';
import ladyfingersImg from '../../../../assets/demo/ingredients/ladyfingers.jpg';
import lemonImg from '../../../../assets/demo/ingredients/lemon.jpg';
import limeImg from '../../../../assets/demo/ingredients/lime.jpg';
import mascarponeImg from '../../../../assets/demo/ingredients/mascarpone.jpg';
import milkImg from '../../../../assets/demo/ingredients/milk.jpg';
import oliveOilImg from '../../../../assets/demo/ingredients/olive-oil.jpg';
import onionImg from '../../../../assets/demo/ingredients/onion.jpg';
import oreganoImg from '../../../../assets/demo/ingredients/oregano.jpg';
import peanutsImg from '../../../../assets/demo/ingredients/peanuts.jpg';
import potatoImg from '../../../../assets/demo/ingredients/potato.jpg';
import riceImg from '../../../../assets/demo/ingredients/rice.jpg';
import riceNoodlesImg from '../../../../assets/demo/ingredients/rice-noodles.jpg';
import saffronImg from '../../../../assets/demo/ingredients/saffron.jpg';
import saltImg from '../../../../assets/demo/ingredients/salt.jpg';
import sugarImg from '../../../../assets/demo/ingredients/sugar.jpg';
import tahiniImg from '../../../../assets/demo/ingredients/tahini.jpg';
import tomateFritoImg from '../../../../assets/demo/ingredients/tomate-frito.jpg';
import tomateSecoImg from '../../../../assets/demo/ingredients/tomate-seco.jpg';
import tomatoImg from '../../../../assets/demo/ingredients/tomato.jpg';
import vinegarImg from '../../../../assets/demo/ingredients/vinegar.jpg';
import waterImg from '../../../../assets/demo/ingredients/water.jpg';
import zucchiniImg from '../../../../assets/demo/ingredients/zucchini.jpg';
import type { IngredientId } from './ingredients';

/**
 * Bundled ingredient photo registry — static imports so Metro can
 * resolve every asset at bundle time (no dynamic require, no runtime
 * URLs). Entries without a photo simply aren't listed; rows render the
 * generic fallback instead. Provenance: CREDITS.json in the assets dir.
 * Images are 384×384 JPEGs, center-cropped; see CREDITS.json for
 * author, license and source per asset.
 */
export const INGREDIENT_IMAGES: Partial<Record<IngredientId, ImageSourcePropType>> = {
  avocado: avocadoImg,
  'baking-powder': bakingPowderImg,
  'bean-sprouts': beanSproutsImg,
  'bell-pepper': bellPepperImg,
  'black-olives': blackOlivesImg,
  'black-pepper': blackPepperImg,
  bread: breadImg,
  butter: butterImg,
  chicken: chickenImg,
  'chicken-stock': chickenStockImg,
  chickpeas: chickpeasImg,
  cilantro: cilantroImg,
  cocoa: cocoaImg,
  coffee: coffeeImg,
  cucumber: cucumberImg,
  cumin: cuminImg,
  egg: eggImg,
  eggplant: eggplantImg,
  feta: fetaImg,
  'fish-sauce': fishSauceImg,
  flour: flourImg,
  garlic: garlicImg,
  'green-beans': greenBeansImg,
  ladyfingers: ladyfingersImg,
  lemon: lemonImg,
  lime: limeImg,
  mascarpone: mascarponeImg,
  milk: milkImg,
  'olive-oil': oliveOilImg,
  onion: onionImg,
  oregano: oreganoImg,
  peanuts: peanutsImg,
  potato: potatoImg,
  rice: riceImg,
  'rice-noodles': riceNoodlesImg,
  saffron: saffronImg,
  salt: saltImg,
  sugar: sugarImg,
  tahini: tahiniImg,
  'tomate-frito': tomateFritoImg,
  'tomate-seco': tomateSecoImg,
  tomato: tomatoImg,
  vinegar: vinegarImg,
  water: waterImg,
  zucchini: zucchiniImg,
};
